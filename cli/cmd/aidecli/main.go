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

	"github.com/compforge/aide/cli"
)

const usage = `Usage: aidecli fs <operation> [arguments] [--json]
       aidecli version
       aidecli input submit --stdin [--authenticated]

Submit accepts one POST /inputs JSON object on stdin and prints the receipt.

  ls    [PATH]         [-l] [--limit N] [--after CURSOR]
  stat  [PATH]         [--follow-links]
  tree  [PATH]         [walk options]
  find  [PATH]         [--name GLOB] [--kind KIND] [--entry-type TYPE] [walk options]
  rg    TEXT [PATH]    [walk options]
  cat   PATH           (print the complete text)
  read  [PATH]         [--offset N] [--expected-version VERSION]

Walk options: --depth N, --limit N, --after CURSOR, --follow-links
For ls, PATH defaults to /. Other optional paths default to /topics.
Text ls lists all direct entries by default. --limit N stops after N visible entries.
Text find and rg scan up to 200 entries across pages. Use --scan-limit N to change
that budget. --limit N controls the size of each walk page.
Read and tree print one page, with continuation flags on stderr when available.
Use --json on paged commands to show continuation fields.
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
	if args[0] == "version" {
		if len(args) != 1 {
			return errors.New("usage: aidecli version")
		}
		_, err := io.WriteString(out, cli.Version())
		return err
	}
	if args[0] == "input" {
		if len(args) == 1 || args[len(args)-1] == "--help" || args[len(args)-1] == "-h" {
			_, err := io.WriteString(out, usage)
			return err
		}
		flags := flag.NewFlagSet("input submit", flag.ContinueOnError)
		stdin := flags.Bool("stdin", false, "read Input JSON from stdin")
		authenticated := flags.Bool("authenticated", false, "include the configured bearer on loopback")
		if args[1] != "submit" || flags.Parse(args[2:]) != nil || !*stdin || flags.NArg() != 0 {
			return errors.New("usage: aidecli input submit --stdin [--authenticated]")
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
		client, err := newAPIClient(*authenticated)
		if err != nil {
			return err
		}
		page, err := client.post("/inputs", body)
		if err != nil {
			return err
		}
		return writeJSON(out, page)
	}
	if args[0] != "fs" {
		return errors.New("unknown command; run aidecli --help")
	}
	if len(args) == 1 || args[1] == "--help" || args[1] == "-h" {
		_, err := io.WriteString(out, usage)
		return err
	}
	query, options, err := parseQuery(args[1], args[2:])
	if errors.Is(err, flag.ErrHelp) {
		_, err = io.WriteString(out, usage)
		return err
	}
	if err != nil {
		return err
	}

	client, err := newAPIClient(true)
	if err != nil {
		return err
	}
	if args[1] == "cat" {
		return client.cat(out, query)
	}
	if options.scanLimit != 0 {
		return client.search(out, os.Stderr, args[1], query, options.scanLimit)
	}
	remaining := options.listLimit
	for {
		raw, err := client.queryFS(query)
		if err != nil {
			return err
		}
		if options.asJSON {
			return writeJSON(out, raw)
		}
		var page fsPage
		if err := json.Unmarshal(raw, &page); err != nil {
			return err
		}
		if remaining > 0 {
			page.Items = page.Items[:min(remaining, len(page.Items))]
			remaining -= len(page.Items)
		}
		if err := page.writeText(out, os.Stderr, args[1], options.long); err != nil {
			return err
		}
		if args[1] != "ls" || page.Next == "" || (options.listLimit > 0 && remaining == 0) {
			return nil
		}
		query["after"] = page.Next
	}
}

type apiClient struct {
	origin     string
	token      string
	httpClient *http.Client
}

func newAPIClient(requireToken bool) (*apiClient, error) {
	origin, token, transport, err := connection(requireToken)
	if err != nil {
		return nil, err
	}
	// Keep credentials and Input bodies on the configured origin across all pages.
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return &apiClient{origin: origin, token: token, httpClient: client}, nil
}

func (client *apiClient) queryFS(query map[string]any) (json.RawMessage, error) {
	body, err := json.Marshal(query)
	if err != nil {
		return nil, err
	}
	return client.post("/fs/query", body)
}

func (client *apiClient) post(path string, body []byte) (json.RawMessage, error) {
	req, err := http.NewRequest(http.MethodPost, client.origin+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if client.token != "" {
		req.Header.Set("Authorization", "Bearer "+client.token)
	}
	resp, err := client.httpClient.Do(req)
	if err != nil {
		return nil, err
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
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, reason)
	}
	var page json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&page); err != nil {
		return nil, fmt.Errorf("invalid response from %s: %w", path, err)
	}
	return page, nil
}

func writeJSON(out io.Writer, page json.RawMessage) error {
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(page)
}
