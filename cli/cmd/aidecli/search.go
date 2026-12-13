package main

import (
	"encoding/json"
	"fmt"
	"io"
)

// @spec The text scan budget counts inspected entries, including pages without matches.
func (client *apiClient) search(out, hints io.Writer, op string, query map[string]any, budget int, long bool) error {
	pageLimit := 20
	if limit, supplied := query["limit"].(int); supplied {
		if limit < 1 || limit > 100 {
			return fmt.Errorf("--limit must be 1..100")
		}
		pageLimit = limit
	}
	scanned := 0
	for scanned < budget {
		limit := min(pageLimit, budget-scanned)
		query["limit"] = limit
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
		if page.Next == "" {
			return nil
		}
		if page.Scanned < 1 || page.Scanned > limit {
			return fmt.Errorf("invalid scanned count in FS search response")
		}
		scanned += page.Scanned
		query["after"] = page.Next
	}
	_, err := fmt.Fprintf(hints, "Search incomplete after scanning %d entries. Increase --scan-limit or narrow the path.\n", scanned)
	return err
}
