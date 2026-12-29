import net from "net";

/**
 * What a limit or a ban counts: a home gets a whole /64 of IPv6, so its addresses are one.
 * @param ip - An address.
 * @returns The same address for IPv4, its /64 for IPv6.
 */
const limitedBy = (ip: string): string => {
    if (!net.isIPv6(ip)) return ip;
    const [head, tail] = ip.split("%")[0].split("::").map(part => part.split(":").filter(Boolean));
    const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
    return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":")}::/64`;
};

export { limitedBy };
