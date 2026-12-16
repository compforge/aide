package main

import (
	"encoding/json"
	"fmt"
	"io"
)

// @spec --limit counts results across pages, including searches with long runs of empty pages.
// @link docs/channel/web.md#只读-fs
func (client *apiClient) search(out, hints io.Writer, op string, query map[string]any, limit int, long bool) error {
	const maxScanned = 65536
	scanned, matches := 0, 0
	for {
		size := 100
		if limit > 0 {
			size = min(size, limit-matches)
		}
		query["limit"] = size
		raw, err := client.queryFS(query)
		if err != nil {
			return err
		}
		var page fsPage
		if err := json.Unmarshal(raw, &page); err != nil {
			return err
		}
		if err := page.writeText(out, hints, op, long); err != nil {
			return err
		}
		matches += len(page.Items)
		if page.Next == "" || limit > 0 && matches >= limit {
			return nil
		}
		if page.Scanned <= 0 || page.Next == query["after"] {
			return fmt.Errorf("FS search did not advance")
		}
		scanned += page.Scanned
		if scanned >= maxScanned {
			_, err := fmt.Fprintf(hints, "%d matches in %d scanned entries. Search incomplete. Narrow the path or depth.\n", matches, scanned)
			return err
		}
		query["after"] = page.Next
	}
}
