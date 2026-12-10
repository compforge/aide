// Command aidecli reads the Aide resource filesystem over the local HTTP API.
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
	"strconv"
	"strings"
	"time"
)

const usage = `Usage: aidecli fs <operation> [arguments]

  ls    [PATH]         [--after CURSOR]
  stat  [PATH]         [--follow-links]
  tree  [PATH]         [walk options]
  find  [PATH]         [--name GLOB] [--kind KIND] [--entry-type TYPE] [walk options]
  rg    TEXT [PATH]    [walk options]
  read  [PATH]         [--offset N] [--expected-version VERSION]

Walk options: --depth N, --limit N, --after CURSOR, --follow-links
PATH defaults to /topics. Each command prints one JSON response page.
Connects to 127.0.0.1 on AIDE_PORT (default 7433) using AIDE_FS_TOKEN.
`

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "aidecli:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	if len(args) == 0 || args[0] == "--help" || args[0] == "-h" {
		_, err := io.WriteString(out, usage)
		return err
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

	port := os.Getenv("AIDE_PORT")
	if port == "" {
		port = "7433"
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		return errors.New("AIDE_PORT must be 1..65535")
	}
	token := os.Getenv("AIDE_FS_TOKEN")
	if token == "" {
		return errors.New("set AIDE_FS_TOKEN to the token configured on your Aide server")
	}
	body, err := json.Marshal(query)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/fs/query", n), bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	// Redirects could leave the loopback endpoint carrying the user's credential.
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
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
		return fmt.Errorf("invalid FS response: %w", err)
	}
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(page)
}
