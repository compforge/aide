package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// @spec cat reads every page from one version before printing the complete text.
// @why Server offsets count UTF-16 code units, so adjacent JSON strings can split a surrogate pair.
func (client *apiClient) cat(out io.Writer, query map[string]any) error {
	var joined strings.Builder
	joined.WriteByte('"')
	offset := 0
	for {
		raw, err := client.queryFS(query)
		if err != nil {
			return err
		}
		var page struct {
			fsEntry
			Text       json.RawMessage
			NextOffset *int
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			return err
		}
		if len(page.Text) < 2 || page.Text[0] != '"' {
			return fmt.Errorf("invalid text in FS read response")
		}
		joined.Write(page.Text[1 : len(page.Text)-1])
		if page.NextOffset == nil {
			break
		}
		if *page.NextOffset <= offset || page.version() == "" {
			return fmt.Errorf("invalid continuation in FS read response")
		}
		if offset == 0 {
			query["expectedVersion"] = page.version()
		}
		offset = *page.NextOffset
		query["offset"] = offset
	}
	joined.WriteByte('"')
	var content string
	if err := json.Unmarshal([]byte(joined.String()), &content); err != nil {
		return err
	}
	_, err := io.WriteString(out, content)
	return err
}
