package main

import (
	"fmt"
	"io"
	"strings"
	"time"
)

type fsLink struct {
	Name string
	Kind string
}

type fsDetails struct {
	Name, UpdatedAt, Preview string
	HasSummary               *bool
	Nature, Subject, Writer  string
	People                   []string
	Parts                    []struct {
		Name, UpdatedAt, Writer string
		Start, End              int
	}
}

type fsEntry struct {
	UpdatedAt       string
	Name            string
	Details         *fsDetails
	Target          *fsLink
	TargetPath      string
	Segment         string
	EntryType       string
	Kind            string
	UID             string
	Parent          *struct{ Reason, Since string }
	ResourceVersion string
	ContentVersion  string
	Path            string
	Depth           int
	Excerpt         string
}

func (e fsEntry) writeListing(text *strings.Builder, label string) {
	target, kind := e.TargetPath, e.Kind
	if e.Target != nil {
		kind = e.Target.Kind
		if target == "" && e.Path == "" {
			target = e.Target.Kind + " " + e.Target.Name
		}
	}
	stamp := e.UpdatedAt
	if stamp == "" && e.Details != nil {
		// Older servers only supply the summary or Note timestamp.
		stamp = e.Details.UpdatedAt
	}
	local := "-"
	if at, err := time.Parse(time.RFC3339, stamp); err == nil {
		local = at.Local().Format("2006-01-02 15:04")
	}
	fmt.Fprintf(text, "%-9s %-10s %-16s  %s", e.EntryType, kind, local, label)
	if target != "" {
		fmt.Fprintf(text, " -> %s", target)
	}
	if d := e.Details; d != nil {
		if d.HasSummary != nil && !*d.HasSummary {
			text.WriteString("  [no summary]")
		}
		if preview := strings.Join(strings.Fields(d.Preview), " "); preview != "" && preview != e.Name {
			fmt.Fprintf(text, "\n    %s", preview)
		}
	}
	text.WriteByte('\n')
}

func (e fsEntry) version() string {
	if e.ContentVersion != "" {
		return e.ContentVersion
	}
	return e.ResourceVersion
}

func (e fsEntry) label() string {
	if e.EntryType == "directory" && !strings.HasSuffix(e.Segment, "/") {
		return e.Segment + "/"
	}
	return e.Segment
}

type fsPage struct {
	fsEntry
	Items      []fsEntry
	Next       string
	Text       string
	NextOffset *int
	Scanned    int
}

func (page fsPage) writeText(out, hints io.Writer, op string, long bool) error {
	var text strings.Builder
	var hint string
	switch op {
	case "read":
		text.WriteString(page.Text)
		if page.NextOffset != nil {
			version := page.version()
			hint = fmt.Sprintf("--offset %d --expected-version '%s'", *page.NextOffset, strings.ReplaceAll(version, "'", "'\\''"))
		}
	case "stat":
		name := page.Name
		if name == "" {
			name = page.Segment
		}
		fmt.Fprintf(&text, "Name: %s\nType: %s\nKind: %s\n", strings.Join(strings.Fields(name), " "), page.EntryType, page.Kind)
		if name != page.Segment {
			fmt.Fprintf(&text, "Segment: %s\n", page.Segment)
		}
		if page.UID != "" {
			fmt.Fprintf(&text, "UID: %s\n", page.UID)
		}
		if page.UpdatedAt != "" {
			fmt.Fprintf(&text, "Updated: %s\n", page.UpdatedAt)
		}
		if page.Parent != nil {
			if page.Parent.Reason != "" {
				fmt.Fprintf(&text, "Parent reason: %s\n", page.Parent.Reason)
			}
			if page.Parent.Since != "" {
				fmt.Fprintf(&text, "Parent since: %s\n", page.Parent.Since)
			}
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
				if !long {
					fmt.Fprintln(&text, e.label())
					continue
				}
				// Older servers qualify duplicate names with a four-part segment.
				if name, _, qualified := strings.Cut(e.Segment, ";"); qualified && e.UID != "" {
					e.Segment = name
					e.writeListing(&text, e.label()+" [uid="+e.UID+"]")
				} else {
					e.writeListing(&text, e.label())
				}
			case "tree":
				fmt.Fprintf(&text, "%s%s\n", strings.Repeat("  ", e.Depth), e.label())
			case "find":
				if long {
					e.writeListing(&text, e.Path)
				} else {
					fmt.Fprintln(&text, e.Path)
				}
			case "rg":
				excerpt := strings.Join(strings.Fields(e.Excerpt), " ")
				if long {
					fmt.Fprintf(&text, "%s  %s\n  %s\n  %s\n", e.Kind, strings.Join(strings.Fields(e.Name), " "), excerpt, e.Path)
				} else {
					fmt.Fprintf(&text, "%s: %s\n", e.Path, excerpt)
				}
			}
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
