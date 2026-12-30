import { Store } from "express-rate-limit";

interface IpInfo {
    ip: string;
    reqcount: number;
    banned: boolean;
    domainId: number;
    domain: string;
    comments: string;
    pubkey?: string;
} 

// What a limit can have besides its numbers: where it counts and who is told the connection it stops.
interface LimitExtras {
    store?: Store;
    stopped?: (connection: string) => unknown;
}

export { IpInfo, LimitExtras };