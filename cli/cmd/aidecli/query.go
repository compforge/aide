package main

import (
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"
)

type fsOptions struct {
	asJSON    bool
	long      bool
	listLimit int
	scanLimit int
}

func parseQuery(op string, args []string) (map[string]any, fsOptions, error) {
	fs := flag.NewFlagSet(op, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var options fsOptions
	if op != "cat" {
		fs.BoolVar(&options.asJSON, "json", false, "print the complete JSON response")
	}
	switch op {
	case "cat":
	case "ls":
		fs.IntVar(&options.listLimit, "limit", 0, "maximum entries in text output")
		fs.BoolVar(&options.long, "l", false, "show entry types and link destinations")
		fs.String("after", "", "page cursor")
	case "stat":
		fs.Bool("follow-links", false, "inspect the target")
	case "tree", "rg", "find":
		fs.Int("depth", 0, "walk depth")
		fs.Int("limit", 0, "page budget")
		if op != "tree" {
			fs.IntVar(&options.scanLimit, "scan-limit", 200, "maximum entries to scan in text mode")
		}
		fs.String("after", "", "page cursor")
		fs.Bool("follow-links", false, "follow links during traversal")
		if op == "find" {
			fs.String("name", "", "name glob")
			fs.String("kind", "", "resource kind")
			fs.String("entry-type", "", "entry type")
		}
	case "read":
		fs.Int("offset", 0, "content offset")
		fs.String("expected-version", "", "content version from a prior page")
	default:
		return nil, fsOptions{}, fmt.Errorf("unknown operation %q; run aidecli fs --help", op)
	}

	// Accept flags on either side of the path. Keep everything after -- literal.
	var positional, literal []string
	if end := slices.Index(args, "--"); end >= 0 {
		args, literal = args[:end], args[end+1:]
	}
	for len(args) > 0 {
		if err := fs.Parse(args); err != nil {
			return nil, fsOptions{}, err
		}
		args = fs.Args()
		if len(args) > 0 {
			positional = append(positional, args[0])
			args = args[1:]
		}
	}
	positional = append(positional, literal...)

	query := map[string]any{"op": op}
	if op == "cat" {
		if len(positional) != 1 {
			return nil, fsOptions{}, fmt.Errorf("usage: aidecli fs cat PATH")
		}
		query["op"] = "read"
	}
	if op == "rg" {
		if len(positional) == 0 || strings.TrimSpace(positional[0]) == "" {
			return nil, fsOptions{}, fmt.Errorf("rg requires a search string")
		}
		query["query"] = positional[0]
		positional = positional[1:]
	}
	if len(positional) > 1 {
		return nil, fsOptions{}, fmt.Errorf("expected at most one Aide FS path")
	}
	if len(positional) == 1 {
		if !strings.HasPrefix(positional[0], "/") {
			return nil, fsOptions{}, fmt.Errorf("Aide FS paths must start with /")
		}
		query["path"] = positional[0]
	} else if op == "ls" {
		query["path"] = "/"
	}
	listLimited := false
	fs.Visit(func(f *flag.Flag) {
		name := f.Name
		switch name {
		case "limit":
			if op == "ls" {
				listLimited = true
				return
			}
		case "json", "l", "scan-limit":
			return
		case "follow-links":
			name = "followLinks"
		case "entry-type":
			name = "entryType"
		case "expected-version":
			name = "expectedVersion"
		}
		query[name] = f.Value.(flag.Getter).Get()
	})
	if listLimited && options.listLimit < 1 {
		return nil, fsOptions{}, fmt.Errorf("--limit must be positive")
	}
	if options.listLimit > 0 && options.asJSON {
		return nil, fsOptions{}, fmt.Errorf("use --limit with text ls")
	}
	if options.long && options.asJSON {
		return nil, fsOptions{}, fmt.Errorf("use -l with text output")
	}
	if op == "find" || op == "rg" {
		if options.scanLimit < 1 {
			return nil, fsOptions{}, fmt.Errorf("--scan-limit must be positive")
		}
		if options.asJSON {
			options.scanLimit = 0
		}
	}
	return query, options, nil
}
