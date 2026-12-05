//go:build unix

package installlog

import "syscall"

// setUmask sets the process umask and returns a func that restores it.
func setUmask(mask int) func() {
	old := syscall.Umask(mask)
	return func() { syscall.Umask(old) }
}
