import { IpInfo } from "../../interfaces/security.js";

interface ConnectionRow extends IpInfo {
	country: string;
}

interface ConnectionQuery {
	search?: string;
	country?: string;
	sort?: string;
	order?: string;
}

/**
 * The connections of the relay an admin asks for, in order.
 * @param rows - All of them.
 * @param query - Words to look for in the address, domain and key; a country by its code, "XX" for the ones that aren't known; the column to order by.
 * @returns A new list.
 */
const pickConnections = (rows: ConnectionRow[], { search, country, sort, order }: ConnectionQuery): ConnectionRow[] => {
	const words = (search || "").trim().toLowerCase();
	const picked = rows.filter(row => (!country || (row.country || "XX") == country) && (words == "" || [row.ip, row.domain, row.pubkey].some(value => String(value || "").toLowerCase().includes(words))));
	if (!["ip", "country", "reqcount", "banned", "domainId", "domain", "pubkey", "comments"].includes(sort || "")) return picked;
	const read = (row: ConnectionRow): string => String(row[sort as keyof ConnectionRow] ?? "");
	const way = String(order).toLowerCase() == "asc" ? 1 : -1;
	return picked.sort((a, b) => way * read(a).localeCompare(read(b), "en", { numeric: true }));
};

export { pickConnections };
export type { ConnectionRow };
