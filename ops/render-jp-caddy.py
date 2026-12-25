#!/usr/bin/env python3
"""Render a Caddy IP allowlist from DB-IP Lite country geolocation data."""

import argparse
import csv
import datetime
import gzip
import ipaddress
import io
import pathlib
import re
import urllib.request

DBIP_URL = "https://download.db-ip.com/free/dbip-country-lite-{month}.csv.gz"
# Tokyo VMs can use globally registered OCI address space that a country DB
# classifies outside JP. Keep the two production VM source IPs explicit.
SELF_IPS = ("127.0.0.1/32", "::1/128", "168.138.208.223/32", "129.203.128.122/32")

# The number of CIDRs says little: DB-IP merged many IPv6 rows in 2026-12 and
# the count fell by a quarter with the same coverage. Check coverage instead.
IPV4_ADDRESSES = (180_000_000, 230_000_000)   # 203 million in 2026-11 and 2026-12
IPV6_SITES = (500_000_000, 900_000_000)       # /48 blocks; 680 million in 2026-12
MAX_CIDRS = 50000                             # keeps the Caddy configuration small
MIN_OVERLAP = 0.95                            # each way, against the list in use


def jp_networks(data):
    networks = []
    for row in csv.reader(io.StringIO(gzip.decompress(data).decode("utf-8"))):
        if len(row) != 3 or row[2] != "JP":
            continue
        start, end = ipaddress.ip_address(row[0]), ipaddress.ip_address(row[1])
        networks.extend(ipaddress.summarize_address_range(start, end))
    networks.extend(ipaddress.ip_network(item) for item in SELF_IPS)
    ipv4 = ipaddress.collapse_addresses(n for n in networks if n.version == 4)
    ipv6 = ipaddress.collapse_addresses(n for n in networks if n.version == 6)
    return [str(network) for network in (*ipv4, *ipv6)]


def size(networks, version):
    return sum(n.num_addresses for n in networks if n.version == version)


def shared(left, right, version):
    """Addresses present in both lists. Each list must be free of overlaps."""
    a, b = (sorted((int(n[0]), int(n[-1])) for n in nets if n.version == version) for nets in (left, right))
    total = i = j = 0
    while i < len(a) and j < len(b):
        total += max(0, min(a[i][1], b[j][1]) - max(a[i][0], b[j][0]) + 1)
        if a[i][1] < b[j][1]:
            i += 1
        else:
            j += 1
    return total


def check_coverage(networks, current=None):
    if len(networks) > MAX_CIDRS:
        raise ValueError(f"DB-IP JP CIDR count is too large: {len(networks)}")
    for version, amount, limits in ((4, size(networks, 4), IPV4_ADDRESSES),
                                    (6, size(networks, 6) >> 80, IPV6_SITES)):
        if not limits[0] <= amount <= limits[1]:
            raise ValueError(f"DB-IP JP IPv{version} coverage is outside the expected range: {amount}")
        if current:
            common = shared(networks, current, version)
            for name, base in (("new", networks), ("current", current)):
                ratio = common / max(1, size(base, version))
                if ratio < MIN_OVERLAP:
                    raise ValueError(f"Only {ratio:.1%} of the {name} IPv{version} JP list is in the other list")


def current_networks(path):
    """The allowlist in the Caddyfile that is in use now."""
    lists = set(re.findall(r"not remote_ip (.+)", path.read_text(encoding="utf-8")))
    if len(lists) != 1:
        raise ValueError("The current Caddyfile must contain exactly one distinct JP allowlist")
    return [ipaddress.ip_network(item) for item in lists.pop().split()]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=pathlib.Path)
    parser.add_argument("--template", type=pathlib.Path,
                        default=pathlib.Path(__file__).with_name("jp-access-Caddyfile.template"))
    parser.add_argument("--current", type=pathlib.Path, help="Caddyfile in use; the new list must agree with it")
    args = parser.parse_args()
    month = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
    request = urllib.request.Request(DBIP_URL.format(month=month), headers={"User-Agent": "QZSS-JP-access/1.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        data = response.read(10_000_000)
    networks = jp_networks(data)
    parsed = [ipaddress.ip_network(item) for item in networks]
    check_coverage(parsed, current_networks(args.current) if args.current else None)
    if not any(ipaddress.ip_address("133.78.37.242") in item for item in parsed):
        raise ValueError("Known Japanese access network is missing")
    if not any(ipaddress.ip_address("168.138.208.223") in item for item in parsed):
        raise ValueError("Known Tokyo cloud network is missing")
    if not any(ipaddress.ip_address("129.203.128.122") in item for item in parsed):
        raise ValueError("Tokyo YouTube stream VM is missing")
    if any(ipaddress.ip_address("8.8.8.8") in item for item in parsed):
        raise ValueError("Known non-JP network is unexpectedly included")
    template = args.template.read_text(encoding="utf-8")
    if template.count("JP_IPS") != 3:
        raise ValueError("Caddy template must contain exactly three JP_IPS placeholders")
    output = template.replace("JP_IPS", " ".join(networks))
    args.output.write_text(output, encoding="utf-8")
    print(f"Rendered {len(networks)} JP/self CIDRs from DB-IP Lite {month} to {args.output}")


if __name__ == "__main__":
    main()
