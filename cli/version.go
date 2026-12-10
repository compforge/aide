// Package cli provides the embedded aidecli version.
package cli

import _ "embed"

//go:embed VERSION
var version string

// Version returns the contents of the CLI VERSION file, including its trailing newline.
func Version() string { return version }
