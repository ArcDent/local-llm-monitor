package main

import "golang.org/x/sys/unix"

func controlPeer(fd int) bool {
	peer, err := unix.GetsockoptXucred(fd, unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	return err == nil && peer.Uid == uint32(unix.Getuid())
}
