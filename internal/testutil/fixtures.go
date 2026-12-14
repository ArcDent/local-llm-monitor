package testutil

import "embed"

//go:embed fixtures
var fixtures embed.FS

func LoadFixture(name string) ([]byte, error) {
	return fixtures.ReadFile("fixtures/" + name)
}
