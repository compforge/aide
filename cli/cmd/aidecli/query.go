package main

import (
	"fmt"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

type fsOperation struct{ use, short, detail string }

const searchHelp = " Repeat -g to include basenames or relative paths. Prefix a pattern with ! to exclude matches and their subtrees. Text follows pages up to the result limit. JSON returns one page. Even if items is empty, repeat the same query with --after <next> until next is null."

var fsOperations = []fsOperation{
	{"ls [PATH]", "List directory entries", "PATH defaults to /. Entries are sorted by full name. Use -t for newest first and -l for local times and indented previews. Sorting precedes pagination and --limit. Text lists all visible entries unless --limit is supplied. JSON returns one page."},
	{"stat [PATH]", "Show metadata for an entry", "PATH defaults to /topics."},
	{"tree [PATH]", "Show a directory tree", "PATH defaults to /topics. Text follows pages automatically. --limit counts visible entries, including the root. JSON returns one page with its continuation cursor."},
	{"find [PATH]", "Find entries by name, path or type", "PATH defaults to /topics. Use --depth 1 for direct children." + searchHelp},
	{"rg TEXT [PATH]", "Search file contents", "PATH defaults to /topics. Use -g 'README.md' for summaries or -g '*/README.md' for direct child summaries at depth 2." + searchHelp},
	{"cat PATH", "Print the complete text of a file", "Reads all pages at the same content version."},
	{"read [PATH]", "Read one page of text", "PATH defaults to /topics. Resume with the offset and version printed for the next page."},
}

func (op fsOperation) command() *cobra.Command {
	cmd := &cobra.Command{Use: op.use, Short: op.short, Long: op.short + ". " + op.detail}
	var options fsOptions
	options.bind(cmd.Name(), cmd.Flags())
	cmd.RunE = func(cmd *cobra.Command, args []string) error {
		query, err := options.query(cmd.Name(), cmd.Flags(), args)
		if err != nil {
			return err
		}
		return runFS(cmd.OutOrStdout(), cmd.ErrOrStderr(), cmd.Name(), query, options)
	}
	return cmd
}

type fsOptions struct {
	asJSON, long, followLinks, byTime       bool
	listLimit, limit, depth, offset         int
	after, name, entryType, expectedVersion string
	globs                                   []string
}

func (o *fsOptions) bind(op string, flags *pflag.FlagSet) {
	if op != "cat" {
		flags.BoolVar(&o.asJSON, "json", false, "print the complete JSON response")
	}
	if op == "ls" || op == "tree" || op == "find" || op == "rg" {
		flags.StringVar(&o.after, "after", "", "resume from a page cursor")
	}
	if op == "ls" || op == "find" {
		flags.BoolVarP(&o.long, "long", "l", false, "include types, summary previews, local update times and available link targets")
	}
	if op == "rg" {
		flags.BoolVarP(&o.long, "long", "l", false, "show the file name and excerpt above each matching path")
	}
	switch op {
	case "ls":
		flags.BoolVarP(&o.byTime, "sort-time", "t", false, "sort by update time, newest first")
		flags.IntVar(&o.limit, "limit", 0, "maximum entries in text output")
	case "cat":
		flags.BoolVarP(&o.long, "long", "l", false, "show summary sections, dates and available Note context")
	case "stat":
		flags.BoolVar(&o.followLinks, "follow-links", false, "inspect the link target")
	case "tree", "rg", "find":
		depth := 8
		limitHelp := "maximum matching entries in text mode or one JSON page (1..100 for JSON)"
		if op == "tree" {
			depth = 2
			limitHelp = "maximum visible entries in text mode, or scan budget for one JSON page (1..100)"
		} else {
			flags.StringArrayVarP(&o.globs, "glob", "g", nil, "match a basename or relative path glob; ! excludes a subtree")
		}
		flags.IntVar(&o.depth, "depth", depth, "maximum walk depth (0..16)")
		flags.IntVar(&o.limit, "limit", 0, limitHelp)
		flags.BoolVar(&o.followLinks, "follow-links", false, "follow links during traversal")
		if op == "find" {
			flags.StringVar(&o.name, "name", "", "match a name glob")
			flags.StringVar(&o.entryType, "type", "", "d (directory), f (file), or l (symlink)")
		}
	case "read":
		flags.IntVar(&o.offset, "offset", 0, "content offset")
		flags.StringVar(&o.expectedVersion, "expected-version", "", "content version from a prior page")
	}
}

func (o *fsOptions) query(op string, flags *pflag.FlagSet, positional []string) (map[string]any, error) {
	query := map[string]any{"op": op}
	if op == "cat" {
		if len(positional) != 1 {
			return nil, fmt.Errorf("usage: aidecli fs cat PATH")
		}
		query["op"] = "read"
	}
	if op == "rg" {
		if len(positional) == 0 || strings.TrimSpace(positional[0]) == "" {
			return nil, fmt.Errorf("rg requires a search string")
		}
		query["query"] = positional[0]
		positional = positional[1:]
	}
	if len(positional) > 1 {
		return nil, fmt.Errorf("expected at most one Aide FS path")
	}
	if len(positional) == 1 {
		if !strings.HasPrefix(positional[0], "/") {
			return nil, fmt.Errorf("Aide FS paths must start with /")
		}
		query["path"] = positional[0]
	} else if op == "ls" {
		query["path"] = "/"
	}
	if flags.Changed("limit") {
		if op == "ls" || !o.asJSON {
			if o.limit < 1 {
				return nil, fmt.Errorf("--limit must be positive")
			}
			if o.asJSON {
				return nil, fmt.Errorf("use --limit with text ls")
			}
			o.listLimit = o.limit
		} else {
			query["limit"] = o.limit
		}
	}
	if o.byTime {
		query["sort"] = "updatedAt"
	}
	if o.long {
		if op == "rg" && o.asJSON {
			return nil, fmt.Errorf("use rg -l with text output")
		}
		if op != "rg" {
			query["details"] = true
		}
	}
	if flags.Changed("depth") {
		query["depth"] = o.depth
	}
	if flags.Changed("after") {
		query["after"] = o.after
	}
	if flags.Changed("follow-links") {
		query["followLinks"] = o.followLinks
	}
	if flags.Changed("name") {
		query["name"] = o.name
	}
	if flags.Changed("glob") {
		query["glob"] = o.globs
	}
	if flags.Changed("type") {
		entryType, ok := map[string]string{"d": "directory", "f": "file", "l": "symlink"}[o.entryType]
		if !ok {
			return nil, fmt.Errorf("--type must be d, f or l")
		}
		query["entryType"] = entryType
	}
	if flags.Changed("offset") {
		query["offset"] = o.offset
	}
	if flags.Changed("expected-version") {
		query["expectedVersion"] = o.expectedVersion
	}
	return query, nil
}
