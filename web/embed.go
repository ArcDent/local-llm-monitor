package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var rawDist embed.FS

// DistFS exposes the built frontend assets rooted at web/dist.
var DistFS fs.FS

func init() {
	sub, err := fs.Sub(rawDist, "dist")
	if err != nil {
		panic(err)
	}
	DistFS = sub
}
