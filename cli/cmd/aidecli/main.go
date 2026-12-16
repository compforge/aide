// Command aidecli accesses Aide over HTTP or HTTPS.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/compforge/aide/cli"
	"github.com/spf13/cobra"
)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "aidecli:", err)
		os.Exit(1)
	}
}

func groupHelp(cmd *cobra.Command, _ []string) error { return cmd.Help() }

func run(args []string, in io.Reader, out io.Writer) error {
	root := &cobra.Command{Use: "aidecli", Short: "Access Aide resources and submit inputs",
		Long:          "Access Aide resources and submit inputs. Connection settings come from ~/.aide/cli.json (or $AIDE_HOME/cli.json), AIDE_BASE_URL, AIDE_PORT, AIDE_FS_TOKEN and AIDE_CA_FILE.",
		SilenceErrors: true, SilenceUsage: true, Args: cobra.NoArgs, RunE: groupHelp}
	root.CompletionOptions.DisableDefaultCmd = true
	root.AddCommand(&cobra.Command{Use: "version", Short: "Print the aidecli version", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			_, err := io.WriteString(cmd.OutOrStdout(), cli.Version())
			return err
		}})
	input := &cobra.Command{Use: "input", Short: "Submit inputs to Aide", Args: cobra.NoArgs, RunE: groupHelp}
	submit := &cobra.Command{Use: "submit --stdin", Short: "Submit one Input JSON object from stdin and print its receipt", Args: cobra.NoArgs}
	var stdin, authenticated bool
	submit.Flags().BoolVar(&stdin, "stdin", false, "read the Input JSON object from stdin (required)")
	submit.Flags().BoolVar(&authenticated, "authenticated", false, "include the configured bearer on loopback")
	submit.RunE = func(cmd *cobra.Command, _ []string) error {
		if !stdin {
			return errors.New("input submit requires --stdin")
		}
		return submitInput(cmd.InOrStdin(), cmd.OutOrStdout(), authenticated)
	}
	input.AddCommand(submit)
	fs := &cobra.Command{
		Use:   "fs",
		Short: "Browse the Aide filesystem",
		Long: `Browse the Aide filesystem. List / to see the catalogs available to you.

  /persons   Look up people by name and read what Aide knows about them.
  /topics    Browse topics and search notes about decisions and ongoing work.
  /outputs   Find and read messages and reports produced by Aide.

Use stat or cat for a known path. Use find --depth 1 for direct children, or
find without --depth for recursive search. Search summaries with rg -g 'README.md'.
Use ls for name order or ls -lt for recent entries with local times and previews.
Use the returned path exactly, including escapes and @ suffixes. Read README.md
when present, then check notes/ for evidence. Use cat -l for section dates,
Note ownership and related people.`,
		Example: `  aidecli fs ls /
  aidecli fs find -l /persons --depth 1 --name '*Alex*'
  aidecli fs stat /topics/Release
  aidecli fs ls -lt /topics/Release/notes --limit 10
  aidecli fs find /topics --depth 1 --type d --name Release
  aidecli fs find /topics --type d --name '*Release*'
  aidecli fs rg 'release decision' /topics -g 'README.md'
  aidecli fs cat -l '/topics/Release/README.md'
  aidecli fs rg 'rollback' /topics -g '**/notes/*'
  aidecli fs find /topics --type d -g '!notes'`,
		Args: cobra.NoArgs,
		RunE: groupHelp,
	}
	for _, op := range fsOperations {
		fs.AddCommand(op.command())
	}
	root.AddCommand(input, fs)
	if args == nil {
		args = []string{}
	}
	root.SetArgs(args)
	root.SetIn(in)
	root.SetOut(out)
	root.SetErr(os.Stderr)
	return root.Execute()
}

func submitInput(in io.Reader, out io.Writer, authenticated bool) error {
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
	client, err := newAPIClient(authenticated)
	if err != nil {
		return err
	}
	page, err := client.post("/inputs", body)
	if err != nil {
		return err
	}
	return writeJSON(out, page)
}

func runFS(out, hints io.Writer, op string, query map[string]any, options fsOptions) error {
	client, err := newAPIClient(true)
	if err != nil {
		return err
	}
	if op == "cat" {
		return client.cat(out, query)
	}
	if !options.asJSON && (op == "find" || op == "rg") {
		return client.search(out, hints, op, query, options.listLimit, options.long)
	}
	remaining := options.listLimit
	for {
		if op == "tree" && !options.asJSON {
			pageSize := 100
			if remaining > 0 {
				pageSize = min(pageSize, remaining)
			}
			query["limit"] = pageSize
		}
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
		if err := page.writeText(out, hints, op, options.long); err != nil {
			return err
		}
		if (op != "ls" && op != "tree") || page.Next == "" || (options.listLimit > 0 && remaining == 0) {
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
