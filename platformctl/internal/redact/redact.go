// Package redact removes credentials from text before it is printed or
// written to a log. Secret values are registered as soon as they are known
// (generated, typed at a prompt or read from a file); common credential
// shapes (KEY=value pairs, bearer tokens, private keys, URL passwords) are
// removed even when nobody registered them.
//
// The install log and the per-step logs run every line through a Scrubber, so
// a new code path that prints a secret by mistake does not reach the disk.
package redact

import (
	"bytes"
	"errors"
	"io"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Placeholder replaces every removed value.
const Placeholder = "[redacted]"

// MinLen is the shortest value Register accepts: shorter strings ("true",
// "admin") would blank out ordinary words.
const MinLen = 6

var (
	mu     sync.RWMutex
	values []string // longest first, so a value never leaves a tail of a longer one
)

// Register adds secret values to remove from all later output. Empty and
// short values are ignored. Safe for concurrent use.
func Register(vs ...string) {
	mu.Lock()
	defer mu.Unlock()
	seen := make(map[string]bool, len(values))
	for _, v := range values {
		seen[v] = true
	}
	changed := false
	for _, v := range vs {
		v = strings.TrimSpace(v)
		if len(v) < MinLen || seen[v] || strings.ContainsAny(v, "\r\n") {
			continue
		}
		seen[v] = true
		values = append(values, v)
		changed = true
	}
	if changed {
		sort.SliceStable(values, func(i, j int) bool { return len(values[i]) > len(values[j]) })
	}
}

// Reset forgets every registered value (tests).
func Reset() {
	mu.Lock()
	defer mu.Unlock()
	values = nil
}

// Registered reports how many values are registered (tests and diagnostics).
func Registered() int {
	mu.RLock()
	defer mu.RUnlock()
	return len(values)
}

type rule struct {
	re   *regexp.Regexp
	repl string
}

// keyWords are parts of a variable or field name that mark its value secret.
const keyWords = `password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|license[_-]?key|encryption[_-]?key|client[_-]?key[_-]?data`

var (
	// KEY=value, KEY: value, "key": "value", --password=value.
	keyValue = regexp.MustCompile(`(?i)([A-Za-z0-9_.-]*(?:` + keyWords + `)[A-Za-z0-9_.-]*)("?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)`)
	// Names of a secret (Secret objects, files), not secret values.
	keyIsName = regexp.MustCompile(`(?i)(name|names|ref|file|path|dir|namespace)$`)

	rules = []rule{
		{regexp.MustCompile(`AGE-SECRET-KEY-1[0-9A-Z]+`), Placeholder},
		{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), Placeholder},
		{regexp.MustCompile(`(?i)\b(?:plat_agent|plat_pat|sdk_live|sdk_test|ghp|gho|ghs|github_pat|glpat)_[A-Za-z0-9_-]{8,}`), Placeholder},
		// k3s join tokens: K10<ca-hash>::<user>:<password>
		{regexp.MustCompile(`\bK10[0-9a-f]{16,}::[^\s"']+`), Placeholder},
		{regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`), Placeholder},
		{regexp.MustCompile(`(?i)\b(authorization:\s*)(?:bearer|basic|token)\s+\S+`), "${1}" + Placeholder},
		{regexp.MustCompile(`(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}`), "${1} " + Placeholder},
		// scheme://user:password@host
		{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://[^\s/:@"']+:)[^\s@/"']+@`), "${1}" + Placeholder + "@"},
	}

	pemBegin = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	pemEnd   = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY-----`)
)

// line redacts one line that is not inside a private-key block.
func line(s string) string {
	if s == "" {
		return s
	}
	mu.RLock()
	for _, v := range values {
		if strings.Contains(s, v) {
			s = strings.ReplaceAll(s, v, Placeholder)
		}
	}
	mu.RUnlock()
	for _, r := range rules {
		s = r.re.ReplaceAllString(s, r.repl)
	}
	return keyValue.ReplaceAllStringFunc(s, func(m string) string {
		sub := keyValue.FindStringSubmatch(m)
		key, sep, val := sub[1], sub[2], sub[3]
		bare := strings.Trim(val, `"'`)
		if keyIsName.MatchString(key) || bare == "" || bare == Placeholder ||
			strings.EqualFold(bare, "true") || strings.EqualFold(bare, "false") {
			return m
		}
		q := ""
		if len(val) > 1 && (val[0] == '"' || val[0] == '\'') {
			q = val[:1]
		}
		return key + sep + q + Placeholder + q
	})
}

// Scrubber redacts text line by line and remembers whether it is inside a
// private-key block, so a key split over many lines is removed whole.
type Scrubber struct{ inKey bool }

// Line returns the redacted line and whether to keep it (lines inside a
// private-key block are dropped; the BEGIN line becomes a placeholder).
func (s *Scrubber) Line(l string) (string, bool) {
	if s.inKey {
		if loc := pemEnd.FindStringIndex(l); loc != nil {
			s.inKey = false
			if rest := strings.TrimSpace(l[loc[1]:]); rest != "" {
				return line(rest), true
			}
		}
		return "", false
	}
	if loc := pemBegin.FindStringIndex(l); loc != nil {
		head := line(l[:loc[0]]) + "[redacted private key]"
		tail := l[loc[1]:]
		if end := pemEnd.FindStringIndex(tail); end != nil {
			return head + line(tail[end[1]:]), true
		}
		s.inKey = true
		return head, true
	}
	return line(l), true
}

// String redacts s, which may span several lines.
func String(s string) string {
	if s == "" {
		return s
	}
	var sc Scrubber
	parts := strings.Split(s, "\n")
	out := parts[:0]
	for _, p := range parts {
		if r, keep := sc.Line(p); keep {
			out = append(out, r)
		}
	}
	return strings.Join(out, "\n")
}

// redactedError keeps the wrapped error for errors.Is/As but prints redacted.
type redactedError struct {
	msg string
	err error
}

func (e *redactedError) Error() string { return e.msg }
func (e *redactedError) Unwrap() error { return e.err }

// Err returns err with a redacted message (nil stays nil).
func Err(err error) error {
	if err == nil {
		return nil
	}
	var r *redactedError
	if errors.As(err, &r) && r == err {
		return err
	}
	return &redactedError{msg: String(err.Error()), err: err}
}

// Writer redacts everything written to it, one complete line at a time.
// Call Flush at the end to write a last line without a newline.
type Writer struct {
	mu  sync.Mutex
	w   io.Writer
	buf []byte
	sc  Scrubber
}

// NewWriter returns a redacting writer in front of w.
func NewWriter(w io.Writer) *Writer { return &Writer{w: w} }

// Write buffers p and writes every completed line, redacted.
func (w *Writer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			break
		}
		l := string(w.buf[:i])
		w.buf = w.buf[i+1:]
		if err := w.emit(l, true); err != nil {
			return len(p), err
		}
	}
	return len(p), nil
}

// Flush writes a pending partial line (redacted).
func (w *Writer) Flush() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) == 0 {
		return nil
	}
	l := string(w.buf)
	w.buf = nil
	return w.emit(l, false)
}

func (w *Writer) emit(l string, newline bool) error {
	cr := strings.HasSuffix(l, "\r")
	l = strings.TrimSuffix(l, "\r")
	r, keep := w.sc.Line(l)
	if !keep {
		return nil
	}
	if cr {
		r += "\r"
	}
	if newline {
		r += "\n"
	}
	_, err := io.WriteString(w.w, r)
	return err
}
