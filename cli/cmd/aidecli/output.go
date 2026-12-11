package main

import (
	"fmt"
	"io"
	"strings"
)

type fsLink struct {
	Name string
	Kind string
}

type fsEntry struct {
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
		fmt.Fprintf(&text, "Name: %s\nType: %s\nKind: %s\n", page.Segment, page.EntryType, page.Kind)
		if page.UID != "" {
			fmt.Fprintf(&text, "UID: %s\n", page.UID)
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
				target := e.TargetPath
				kind := e.Kind
				if e.Target != nil {
					kind = e.Target.Kind
					if target == "" {
						target = e.Target.Kind + " " + e.Target.Name
					}
				}
				name, _, qualified := strings.Cut(e.Segment, ";")
				e.Segment = name
				fmt.Fprintf(&text, "%-9s %-10s %s", e.EntryType, kind, e.label())
				if qualified && e.UID != "" {
					fmt.Fprintf(&text, " [uid=%s]", e.UID)
				}
				if target != "" {
					fmt.Fprintf(&text, " -> %s", target)
				}
				fmt.Fprintln(&text)
			case "tree":
				fmt.Fprintf(&text, "%s%s\n", strings.Repeat("  ", e.Depth), e.label())
			case "find":
				fmt.Fprintln(&text, e.Path)
			case "rg":
				fmt.Fprintf(&text, "%s: %s\n", e.Path, strings.Join(strings.Fields(e.Excerpt), " "))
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
