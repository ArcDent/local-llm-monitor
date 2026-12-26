FROM fedora:43
RUN dnf -y install systemd dbus-daemon procps-ng tcpdump socat iproute && dnf clean all
RUN useradd -m u && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/u
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
