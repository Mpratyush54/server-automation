// Package installlog keeps a private, redacted log of an install, upgrade or
// recover run. Everything the run prints (its own output and the output of
// the commands it starts) passes through redact before it reaches the
// terminal or the log file. The log lives in a root-only directory and is
// created mode 0600 before anything is written to it.
package installlog

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/fatih/color"
	"golang.org/x/term"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

// DefaultDir holds the run logs (mode 0700).
const DefaultDir = "/var/log/cairn"

// Dir is DefaultDir; tests point it elsewhere.
var Dir = DefaultDir

// Path returns the log file for a command ("provision", "upgrade", ...).
func Path(name string) string { return filepath.Join(Dir, name+".log") }

// EnsurePrivateDir creates dir mode 0700 and tightens an existing one.
func EnsurePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// OpenPrivate opens path for writing with mode 0600: the umask is 077 while
// the file is created and the mode is set explicitly before the first write,
// so an existing file with a looser mode is tightened too. The parent
// directory is created 0700 when missing.
func OpenPrivate(path string, flag int) (*os.File, error) {
	dir := filepath.Dir(path)
	if _, err := os.Stat(dir); os.IsNotExist(err) {
		if err := EnsurePrivateDir(dir); err != nil {
			return nil, err
		}
	}
	restore := setUmask(0o077)
	f, err := os.OpenFile(path, flag|os.O_WRONLY|os.O_CREATE, 0o600)
	restore()
	if err != nil {
		return nil, err
	}
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// WritePrivate writes data to path atomically with mode 0600.
func WritePrivate(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := OpenPrivate(tmp, os.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

var ansi = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

// Lines that ShowOnce sends through the session carry this marker: the
// value goes to an interactive terminal only, never into the log.
const (
	ttyMarker = "\x00cairn-terminal-only\x00"
	ttySep    = "\x00"
)

// IsTerminal reports whether f is an interactive terminal (tests replace it).
var IsTerminal = func(f *os.File) bool { return term.IsTerminal(int(f.Fd())) }

var (
	activeMu sync.Mutex
	active   *Session
)

// Session tees stdout and stderr through the redactor into a log file.
type Session struct {
	Path string

	log              *os.File
	logMu            sync.Mutex
	origOut, origErr *os.File
	colorOut         io.Writer
	colorErr         io.Writer
	outW, errW       *os.File
	tty              bool
	wg               sync.WaitGroup
	closeOnce        sync.Once
}

// Start opens the log at path and routes os.Stdout, os.Stderr and the color
// writers through the redactor. Close restores them; call it before exit.
func Start(path string) (*Session, error) {
	if err := EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return nil, err
	}
	f, err := OpenPrivate(path, os.O_APPEND)
	if err != nil {
		return nil, err
	}
	fmt.Fprintf(f, "\n# %s  platformctl %s\n", time.Now().UTC().Format(time.RFC3339),
		redact.String(strings.Join(os.Args[1:], " ")))
	outR, outW, err := os.Pipe()
	if err != nil {
		f.Close()
		return nil, err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		f.Close()
		outR.Close()
		outW.Close()
		return nil, err
	}
	s := &Session{Path: path, log: f, origOut: os.Stdout, origErr: os.Stderr,
		colorOut: color.Output, colorErr: color.Error, outW: outW, errW: errW}
	s.tty = IsTerminal(s.origOut)
	s.wg.Add(2)
	go s.pump(outR, s.origOut)
	go s.pump(errR, s.origErr)
	os.Stdout, os.Stderr = outW, errW
	color.Output, color.Error = outW, errW
	activeMu.Lock()
	active = s
	activeMu.Unlock()
	return s, nil
}

// Close restores the terminal writers, drains the pipes and closes the log.
// It waits at most a few seconds for processes that still hold the pipe.
func (s *Session) Close() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		activeMu.Lock()
		if active == s {
			active = nil
		}
		activeMu.Unlock()
		os.Stdout, os.Stderr = s.origOut, s.origErr
		color.Output, color.Error = s.colorOut, s.colorErr
		s.outW.Close()
		s.errW.Close()
		done := make(chan struct{})
		go func() { s.wg.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
		s.logMu.Lock()
		s.log.Close()
		s.logMu.Unlock()
	})
}

// Note writes a redacted line to the log only (for example the final error,
// which the command line prints on its own).
func (s *Session) Note(text string) {
	if s == nil {
		return
	}
	s.writeLog(redact.String(text) + "\n")
}

func (s *Session) writeLog(text string) {
	s.logMu.Lock()
	defer s.logMu.Unlock()
	_, _ = io.WriteString(s.log, ansi.ReplaceAllString(text, ""))
}

// pump copies one pipe to the terminal and the log, a redacted line at a
// time. A partial line (a prompt waiting for input) is written as soon as
// the pipe is drained.
func (s *Session) pump(r *os.File, out *os.File) {
	defer s.wg.Done()
	defer r.Close()
	var sc redact.Scrubber
	var pending []byte
	buf := make([]byte, 32*1024)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			pending = append(pending, buf[:n]...)
			for {
				i := indexNL(pending)
				if i < 0 {
					break
				}
				s.handle(string(pending[:i]), "\n", out, &sc)
				pending = pending[i+1:]
			}
			if len(pending) > 0 && n < len(buf) {
				s.handle(string(pending), "", out, &sc)
				pending = nil
			}
		}
		if err != nil {
			if len(pending) > 0 {
				s.handle(string(pending), "", out, &sc)
			}
			return
		}
	}
}

func indexNL(b []byte) int {
	for i, c := range b {
		if c == '\n' {
			return i
		}
	}
	return -1
}

func (s *Session) handle(l, nl string, out *os.File, sc *redact.Scrubber) {
	if strings.HasPrefix(l, ttyMarker) {
		parts := strings.SplitN(l[len(ttyMarker):], ttySep, 3)
		if len(parts) == 3 {
			shown, hidden, logged := parts[0], parts[1], parts[2]
			if s.tty {
				_, _ = io.WriteString(out, shown+nl)
			} else {
				_, _ = io.WriteString(out, redact.String(hidden)+nl)
			}
			s.writeLog(redact.String(logged) + nl)
			return
		}
	}
	cr := strings.HasSuffix(l, "\r")
	r, keep := sc.Line(strings.TrimSuffix(l, "\r"))
	if !keep {
		return
	}
	if cr {
		r += "\r"
	}
	_, _ = io.WriteString(out, r+nl)
	s.writeLog(r + nl)
}

// ShowOnce prints a value a person must see once (the initial admin
// password): only on an interactive terminal, never into a log or a pipe.
// Elsewhere it says where the value is stored.
func ShowOnce(label, value, storedAt string) {
	shown := fmt.Sprintf("    %s %s", label, value)
	// No "Label:" in the notices: the redactor reads "Password: <word>" as a
	// credential and would replace the next word ("Password: [redacted] shown").
	name := strings.TrimSuffix(strings.TrimSpace(label), ":")
	hidden := fmt.Sprintf("    %s not shown (output is not a terminal); stored in %s", name, storedAt)
	logged := fmt.Sprintf("    %s shown on the terminal only; stored in %s", name, storedAt)
	activeMu.Lock()
	s := active
	activeMu.Unlock()
	if s != nil && !strings.ContainsAny(value, "\x00\n") {
		fmt.Fprint(os.Stdout, ttyMarker+shown+ttySep+hidden+ttySep+logged+"\n")
		return
	}
	if IsTerminal(os.Stdout) {
		fmt.Fprintln(os.Stdout, shown)
		return
	}
	fmt.Fprintln(os.Stdout, hidden)
}
