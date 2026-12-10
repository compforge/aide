// Command aidecli accesses Aide over HTTP or HTTPS.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

const usage = `Usage: aidecli fs <operation> [arguments]
       aidecli input submit --stdin

Submit accepts one POST /inputs JSON object on stdin and prints the receipt.

  ls    [PATH]         [--after CURSOR]
  stat  [PATH]         [--follow-links]
  tree  [PATH]         [walk options]
  find  [PATH]         [--name GLOB] [--kind KIND] [--entry-type TYPE] [walk options]
  rg    TEXT [PATH]    [walk options]
  read  [PATH]         [--offset N] [--expected-version VERSION]

Walk options: --depth N, --limit N, --after CURSOR, --follow-links
PATH defaults to /topics. Each command prints one JSON response page.
Connects to 127.0.0.1 on AIDE_PORT (default 7433), or to an HTTPS origin
set by AIDE_BASE_URL. AIDE_FS_TOKEN is required for FS and for remote Input.
AIDE_CA_FILE optionally selects a PEM CA bundle for HTTPS verification.
Defaults can be stored in ~/.aide/cli.json (or $AIDE_HOME/cli.json).
`

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "aidecli:", err)
		os.Exit(1)
	}
}

func run(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" {
		_, err := io.WriteString(out, usage)
		return err
	}
	if args[0] == "input" {
		if len(args) == 1 || args[len(args)-1] == "--help" || args[len(args)-1] == "-h" {
			_, err := io.WriteString(out, usage)
			return err
		}
		if len(args) != 3 || args[1] != "submit" || args[2] != "--stdin" {
			return errors.New("usage: aidecli input submit --stdin")
		}
		const maxBody = 128 << 10
		body, err := io.ReadAll(io.LimitReader(in, maxBody+1))
		if err != nil {
			return err
		}
		if len(body) > maxBody {
			return errors.New("input exceeds 128 KiB")
		}
		if trimmed := bytes.TrimSpace(body); !json.Valid(trimmed) || trimmed[0] != '{' {
			return errors.New("expected one JSON object on stdin")
		}
		return post("/inputs", body, out)
	}
	if args[0] != "fs" {
		return errors.New("unknown command; run aidecli --help")
	}
	if len(args) == 1 || args[1] == "--help" || args[1] == "-h" {
		_, err := io.WriteString(out, usage)
		return err
	}
	query, err := parseQuery(args[1], args[2:])
	if errors.Is(err, flag.ErrHelp) {
		_, err = io.WriteString(out, usage)
		return err
	}
	if err != nil {
		return err
	}

	body, err := json.Marshal(query)
	if err != nil {
		return err
	}
	return post("/fs/query", body, out)
}

func post(path string, body []byte, out io.Writer) error {
	origin, token, transport, err := connection(path)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, origin+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	// Keep credentials and Input bodies on the configured origin.
	client := http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var detail struct {
			Error  string
			Fields []string
		}
		_ = json.NewDecoder(resp.Body).Decode(&detail)
		reason := detail.Error
		if reason == "" {
			reason = http.StatusText(resp.StatusCode)
		}
		if len(detail.Fields) > 0 {
			reason += " (" + strings.Join(detail.Fields, ", ") + ")"
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, reason)
	}
	var page json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
		return fmt.Errorf("invalid response from %s: %w", path, err)
	}
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(page)
}
