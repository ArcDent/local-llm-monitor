package main

import "golang.org/x/sys/unix"

func controlPeer(fd int) bool {
	peer, err := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	return err == nil && peer.Uid == uint32(unix.Getuid())
}
