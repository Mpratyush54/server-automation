//go:build !unix

package installlog

// setUmask is a no-op where there is no umask; OpenPrivate still sets the mode.
func setUmask(int) func() { return func() {} }
