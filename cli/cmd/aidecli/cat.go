package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"unicode/utf16"
)

// @spec cat reads every page from one version before printing the complete text.
// @why Server offsets count UTF-16 code units, so adjacent JSON strings can split a surrogate pair.
func (client *apiClient) cat(out io.Writer, query map[string]any) error {
	var joined strings.Builder
	joined.WriteByte('"')
	var details *fsDetails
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
		if offset == 0 {
			details = page.Details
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
	if details != nil {
		content = details.withContext(content)
	}
	_, err := io.WriteString(out, content)
	return err
}

// Section boundaries are offsets in the original UTF-16 text, across all pages.
func (d *fsDetails) withContext(content string) string {
	var text strings.Builder
	title := "# " + strings.Join(strings.Fields(d.Name), " ")
	fmt.Fprintln(&text, title)
	if len(d.Parts) < 2 && strings.HasPrefix(content, title+"\n") {
		content = strings.TrimLeft(content[len(title):], "\r\n")
	}
	if d.UpdatedAt != "" {
		fmt.Fprintf(&text, "Updated: %s\n", d.UpdatedAt)
	}
	if d.HasSummary != nil && !*d.HasSummary {
		text.WriteString("[no summary]\n")
	}
	writer := d.Writer
	if len(d.Parts) == 1 {
		writer = d.Parts[0].Writer
	}
	if writer != "" {
		fmt.Fprintf(&text, "Maintained by: %s\n", writer)
	}
	if d.Subject != "" {
		fmt.Fprintf(&text, "Subject: %s\n", d.Subject)
	}
	if d.Nature != "" {
		fmt.Fprintf(&text, "Nature: %s\n", d.Nature)
	}
	if len(d.People) > 0 {
		fmt.Fprintf(&text, "People: %s\n", strings.Join(d.People, ", "))
	}
	if len(d.Parts) < 2 {
		return text.String() + "\n" + content
	}
	units := utf16.Encode([]rune(content))
	for i, part := range d.Parts {
		if part.Start < 0 || part.Start > part.End || part.End > len(units) {
			return content
		}
		title := strings.Join(strings.Fields(part.Name), " ")
		if title == "" {
			title = fmt.Sprintf("Summary %d", i+1)
		}
		fmt.Fprintf(&text, "\n## %s · %s\n", title, part.UpdatedAt)
		if part.Writer != "" {
			fmt.Fprintf(&text, "Maintained by: %s\n", part.Writer)
		}
		fmt.Fprintf(&text, "\n%s\n", string(utf16.Decode(units[part.Start:part.End])))
	}
	return text.String()
}
