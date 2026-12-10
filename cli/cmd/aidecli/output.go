package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

type fsEntry struct {
	Segment         string
	EntryType       string
	Kind            string
	UID             string
	ResourceVersion string
	ContentVersion  string
	Path            string
	Depth           int
	Excerpt         string
}

func (e fsEntry) label() string {
	if e.EntryType == "directory" && !strings.HasSuffix(e.Segment, "/") {
		return e.Segment + "/"
	}
	return e.Segment
}

// @spec Text output keeps continuation arguments off stdout, including for empty search pages.
func writeFS(out, hints io.Writer, op string, raw json.RawMessage) error {
	var page struct {
		fsEntry
		Items      []fsEntry
		Next       string
		Text       string
		NextOffset *int
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		return err
	}
	var text strings.Builder
	var hint string
	switch op {
	case "read":
		text.WriteString(page.Text)
		if page.NextOffset != nil {
			version := page.ContentVersion
			if version == "" {
				version = page.ResourceVersion
			}
			hint = fmt.Sprintf("--offset %d --expected-version '%s'", *page.NextOffset, strings.ReplaceAll(version, "'", "'\\''"))
		}
	case "stat":
		fmt.Fprintf(&text, "Name: %s\nType: %s\nKind: %s\n", page.Segment, page.EntryType, page.Kind)
		if page.UID != "" {
			fmt.Fprintf(&text, "UID: %s\n", page.UID)
		}
		if page.ResourceVersion != "" {
			fmt.Fprintf(&text, "Resource version: %s\n", page.ResourceVersion)
		}
		if page.ContentVersion != "" {
			fmt.Fprintf(&text, "Content version: %s\n", page.ContentVersion)
		}
	default:
		for _, e := range page.Items {
			switch op {
			case "ls":
				fmt.Fprintln(&text, e.label())
			case "tree":
				fmt.Fprintf(&text, "%s%s\n", strings.Repeat("  ", e.Depth), e.label())
			case "find":
				fmt.Fprintln(&text, e.Path)
			case "rg":
				fmt.Fprintf(&text, "%s: %s\n", e.Path, strings.Join(strings.Fields(e.Excerpt), " "))
			}
		}
		if page.Next != "" {
			hint = "--after " + page.Next
		}
	}
	if _, err := io.WriteString(out, text.String()); err != nil {
		return err
	}
	if hint != "" {
		_, err := fmt.Fprintln(hints, "Continue with", hint)
		return err
	}
	return nil
}
