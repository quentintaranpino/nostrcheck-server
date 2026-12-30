
const allowedTableNames = ["registered", "mediafiles", "lightning", "domains", "banned", "invitations", "ips", "events", "filetypes", "plugins", "auditlog"];
const allowedFieldNames = [ "allowed", 
                            "active", 
                            "banned",
                            "visibility", 
                            "comments", 
                            "username", 
                            "pubkey", 
                            "hex", 
                            "domain", 
                            "checked", 
                            "lightningaddress", 
                            "paid", 
                            "originid", 
                            "origintable", 
                            "reason",
                            "createdate",
                            "requireinvite",
                            "requirepayment",
                            "maxsatoshi",
                            "infractions",
                            "pendingotc", 
                            "original_mime",
                            "original_extension",
                            "converted_mime",
                            "converted_extension",
                            "status",
                            "nsfw",
                        ];

const allowedFieldNamesAndValues = [
    {field: "allowed", values: [0, 1]},
    {field: "active", values: [0, 1]},
    {field: "banned", values: [0, 1]},
    {field: "visibility", values: [0, 1]},
    {field: "checked", values: [0, 1]},
    {field: "nsfw", values: [0, 1]},
    {field: "comments", values: ["string"]},
    {field: "username", values: ["string"]},
    {field: "pubkey", values: ["string"]},
    {field: "hex", values: ["string"]},
    {field: "domain", values: ["string"]},
    {field: "id", values: ["number"]},
    {field: "date", values: ["string"]},
    {field: "lightningaddress", values: ["string"]},
    {field: "paid", values: [0, 1]},
    {field: "originid", values: ["number"]},
    {field: "origintable", values: ["string"]},
    {field: "original_hash", values: ["string"]},
    {field: "reason", values: ["string"]},
    {field: "createdate", values: ["string"]},
    {field: "requireinvite", values: [0, 1]},
    {field: "requirepayment", values: [0, 1]},
    {field: "maxsatoshi", values: ["number"]},
    {field: "infractions", values: ["number"]},
    {field: "pendingotc", values: [0, 1]},
    {field: "original_mime", values: ["string"]},
    {field: "original_extension", values: ["string"]},
    {field: "converted_mime", values: ["string"]},
    {field: "converted_extension", values: ["string"]},
    // auditlog.status. Putting a row back to "pending" is how a failed
    // notification gets retried by the sweeper. Note the allowlist is keyed by
    // field name, not by table, so this also narrows mediafiles.status edits to
    // these three values (nothing in the frontend writes that column).
    {field: "status", values: ["pending", "sent", "failed"]},
];

interface moduleDataReturnMessage {
    total: number;
    totalNotFiltered: number;
    rows: any;
    // Rows a search looked at when it did not reach the oldest one.
    searched?: number;
}

// Moderation gallery (dense thumbnail grid on the dashboard). It needs the
// blurhash for the tile placeholder and the raw filesize, neither of which the
// hosted files table asks for, so it carries its own field list.
const mediaModerationSelectFields: string[] = [
    "mediafiles.id",
    "mediafiles.pubkey",
    "mediafiles.filename",
    "mediafiles.mimetype",
    "mediafiles.original_hash",
    "mediafiles.blurhash",
    "mediafiles.dimensions",
    "mediafiles.filesize",
    "mediafiles.checked",
    "mediafiles.active",
    "mediafiles.visibility",
    "mediafiles.nsfw",
    "DATE_FORMAT(mediafiles.date, '%Y-%m-%d %H:%i') as date",
    "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1') THEN 1 ELSE 0 END as banned",
    "(SELECT registered.username FROM registered WHERE registered.hex = mediafiles.pubkey LIMIT 1) as username",
    // The category of the active ban, so a banned tile can say why.
    "(SELECT banned.category FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1' LIMIT 1) as bancategory",
];

// Why a ban exists, as a closed set instead of free text. Ordered by how often
// they get used, not alphabetically: CSAM is 93% of the existing 488 bans, so it
// is the first thing the operator's hand reaches for. `severity` drives the
// colour, so CSAM never reads like QUESTIONABLE.
//
// SERVICE_ABUSE and not ABUSE: in a list where CSAM is most of the traffic,
// "abuse" gets read as child abuse. It is also not illegal content, so it stays
// neutral in colour and away from the two reds. It covers resource abuse: a
// declared type that doesn't match the bytes, or the server being used as private
// hosting or a CDN.
const banCategories: { name: string; severity: string; description: string }[] = [
    { name: "CSAM",          severity: "danger",    description: "Child sexual abuse material" },
    { name: "ILLEGAL",       severity: "danger",    description: "Otherwise illegal content" },
    { name: "VIOLENCE",      severity: "warning",   description: "Graphic violence or gore" },
    { name: "QUESTIONABLE",  severity: "secondary", description: "Borderline, kept out of the public listings" },
    { name: "SERVICE_ABUSE", severity: "secondary", description: "Resource abuse: declared type that does not match the content, or the server used as hosting or a CDN" },
    { name: "OTHER",         severity: "secondary", description: "Anything the categories above do not cover" },
];

const banCategoryNames: string[] = banCategories.map(category => category.name);

// Status buckets the gallery can filter by. Anything else is rejected, the
// value never reaches the SQL.
// "nsfw" is its own column now, and it overlaps "checked" on purpose: flagging a
// file is a review decision, so an nsfw file is also a checked one. The gallery
// tells them apart with its own badge.
// "safe" is the complement inside checked: reviewed and NOT nsfw, the bucket to
// audit for false safes.
const mediaModerationStatus = ["pending", "checked", "safe", "nsfw", "active", "inactive", "banned", "all"];

// The gallery filters on four independent conditions, ANDed. Each is "1" (yes),
// "0" (no) or "" (any). The old status buckets are just named combinations of
// them, kept so old clients and stored filters keep working.
type mediaModerationFacet = "" | "0" | "1";

interface mediaModerationFacets {
    active: mediaModerationFacet;   // active = 1 / active <> 1
    checked: mediaModerationFacet;  // reviewed: checked = 1 / checked <> 1
    nsfw: mediaModerationFacet;     // nsfw = 1 / nsfw <> 1
    banned: mediaModerationFacet;   // active row in banned / none
}

const mediaModerationFacetKeys: (keyof mediaModerationFacets)[] = ["active", "checked", "nsfw", "banned"];

const mediaModerationStatusFacets: { [status: string]: mediaModerationFacets } = {
    // Inactive and banned files leave the queue: nobody is served them, so they
    // would only bury the real work.
    pending:  { active: "1", checked: "0", nsfw: "",  banned: "0" },
    checked:  { active: "",  checked: "1", nsfw: "",  banned: "" },
    safe:     { active: "",  checked: "1", nsfw: "0", banned: "" },
    nsfw:     { active: "",  checked: "",  nsfw: "1", banned: "" },
    active:   { active: "1", checked: "",  nsfw: "",  banned: "" },
    inactive: { active: "0", checked: "",  nsfw: "",  banned: "" },
    banned:   { active: "",  checked: "",  nsfw: "",  banned: "1" },
    all:      { active: "",  checked: "",  nsfw: "",  banned: "" },
};

// Fields the "nsfw" action writes, and the value each one takes. The flag never
// travels alone: marking also sets checked = 1 because deciding a file is nsfw
// *is* reviewing it, and unmarking leaves checked where it was. visibility is
// never touched, it belongs to the uploader. Both columns go in a single UPDATE
// per row so a file can't end up half marked.
const mediaModerationNsfwFields: { [key: string]: { nsfw: number; checked: number } } = {
    "1": { nsfw: 1, checked: 1 },
    "0": { nsfw: 0, checked: 1 },
};

interface mediaModerationFilters extends mediaModerationFacets {
    mimetype: string;
    pubkey: string;
    since: string;   // "YYYY-MM-DD" or "" (inclusive, from midnight)
    until: string;   // "YYYY-MM-DD" or "" (inclusive, to 23:59:59)
    category?: string; // ban category (CSAM, ...) or "": only files with an active ban of that category
    uploaders?: string[]; // only the files of these pubkeys, the ones a name belongs to
    hash?: string; // only the file with this hash, as it came or as it is served
    reported?: number[]; // only these files, the ones with a report still to handle
}

// What the gallery needs to know about a notification: which row to retry, how
// it went, and why it failed. Whatever the notification layer hands back gets
// coerced into this before it reaches a tile.
interface notificationStatusRow {
    id: number;
    status: string;
    attempts: number;
    lasterror: string;
}

const ModuleDataTables: { [key: string]: string } = {
    "nostraddress": "registered",
    "media": "mediafiles",
    "lightning": "lightning",
    "domains": "domains",
    "payments": "transactions",
    "banned": "banned",
    "register": "invitations",
    "ips": "ips",
    "relay": "events",
    "filetypes": "filetypes",
    "auditlog": "auditlog",
};

const moduleDataKeys: { [key: string]: string } = {
    "registeredData": "registered",
    "filesData": "mediafiles",
    "lightningData": "lightning",
    "domainsData": "domains",
    "paymentsData": "transactions",
    "bannedData": "banned",
    "invitesData": "invitations",
    "ipsData": "ips",
    "eventsData": "events",
    "filetypesData": "filetypes",
    "pluginsData": "plugins",
    "auditlogData": "auditlog",
};

// What identifies a row in human terms, per table. Read before a delete so the
// audit entry can say what was removed: after the DELETE the row is gone and an
// id on its own tells nobody anything a year later.
const recordKeyFields: { [key: string]: string[] } = {
    "mediafiles": ["filename"],
    "registered": ["username", "hex"],
    "ips": ["ip"],
    "events": ["event_id"],
    "banned": ["originid", "origintable"],
    "domains": ["domain"],
    "lightning": ["lightningaddress"],
    "invitations": ["code"],
    "filetypes": ["original_mime"],
    "auditlog": ["eventtype", "origintable", "originid"],
};

const moduleDataIndex: { [key: string]: string } = {
    "registeredData": "hex",
    "filesData": "filename",
    "lightningData": "lightningaddress",
    "domainsData": "domain",
    "paymentsData": "paymenthash",
    "invitesData": "inviteeid",
};

const moduleDataWhereFields: { [key: string]: [string] } = {
    "nostraddress":     ["registered.id, " + 
                        "registered.username, " + 
                        "registered.pubkey, " +
                        "registered.hex, " +
                        "registered.domain, " +
                        "registered.date, " +
                        "registered.comments, " +
                        "registered.pendingotc"],
    "media":            ["mediafiles.id, " +
                        "mediafiles.pubkey, " +
                        "mediafiles.filename, " +
                        "mediafiles.original_hash, " +
                        "mediafiles.hash, " +
                        "mediafiles.status, " +
                        "mediafiles.dimensions, " +
                        "mediafiles.filesize, " +
                        "mediafiles.date, " +
                        "mediafiles.comments, " +
                        "username, " +
                        "satoshi" ],
    "lightning":        ["lightning.id, " +
                        "lightning.pubkey, " +
                        "lightning.lightningaddress, " +
                        "lightning.comments"],
    "domains":          ["domains.id, " +
                        "domains.domain, " +
                        "domains.active, " +
                        "domains.checked, " +
                        "domains.requireinvite, " +
                        "domains.requirepayment, " +
                        "domains.comments"],
    "payments":         ["transactions.id, " +
                        "transactions.paymenthash, " +
                        "transactions.paymentrequest, " +
                        "transactions.satoshi, " +
                        "transactions.paid, " +
                        "transactions.createddate, " +
                        "transactions.expirydate, " +
                        "transactions.paiddate, " +
                        "transactions.comments"],
    "banned":           ["banned.id, " +
                        "banned.active, " +
                        "banned.originid, " +
                        "banned.origintable, " +
                        "banned.category, " +
                        "banned.reason, " +
                        // Searchable so a filing reference finds every object that
                        // went in with it, which is the question a follow-up from
                        // the authority arrives as.
                        "banned.reportref, " +
                        "banned.reported, " +
                        "banned.createddate"],
    "register":         ["invitations.id, " +
                        "invitations.code, " +
                        "invitations.domain, " +
                        "origin, " +
                        "usedby, " +
                        "invitations.createdate, " +
                        "invitations.inviteedate, " +
                        "invitations.comments"],
    "ips":              ["ips.id, " +
                        "ips.active, " +
                        "ips.checked, " +
                        "ips.ip, " +
                        "ips.firstseen, " +
                        "ips.lastseen, " +
                        "ips.reqcount, " +
                        "ips.infractions, " +
                        "ips.comments"],
    "relay": [
                        "events.id, " +   
                        "events.active, " +
                        "events.checked, " +
                        "events.event_id, " +
                        "events.pubkey, " +
                        "events.kind, " +
                        "events.content, " +
                        "events.created_at, " +
                        "events.received_at"
                        ],
    "filetypes": [
                        "filetypes.id, " +
                        "filetypes.active, " +
                        "filetypes.original_mime, " +
                        "filetypes.original_extension, " +
                        "filetypes.converted_mime, " +
                        "filetypes.converted_extension, " +
                        "filetypes.comments "
                        ],
    "auditlog": [
                        "auditlog.id, " +
                        "auditlog.eventtype, " +
                        "auditlog.origintable, " +
                        "auditlog.originid, " +
                        "auditlog.tenant, " +
                        "auditlog.actor, " +
                        "auditlog.source, " +
                        "auditlog.pubkey, " +
                        "auditlog.ip, " +
                        "auditlog.filehash, " +
                        "auditlog.previous_value, " +
                        "auditlog.new_value, " +
                        "auditlog.reason, " +
                        "auditlog.channel, " +
                        "auditlog.status, " +
                        "auditlog.lasterror"
                        ]
};

const moduleDataSelectFields: { [key: string]: string } = {
    "nostraddress":     "registered.id, " + 
                        "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(registered.id AS CHAR) AND banned.origintable = 'registered' and banned.active = '1') THEN 1 ELSE 0 END as banned, " +
                        "registered.checked, " + 
                        "registered.active, " +
                        "registered.allowed, " +
                        "registered.pendingotc, " +
                        "registered.username, " +
                        "registered.balance, " +
                        "(SELECT transactions.paid FROM transactions WHERE registered.transactionid = transactions.id LIMIT 1) as paid, " +
                        "(SELECT transactions.satoshi FROM transactions WHERE registered.transactionid = transactions.id LIMIT 1) as satoshi, " +
                        // Still waiting in Check people (WAITING in lib/doubts.ts).
                        "CASE WHEN registered.active = 1 AND EXISTS (SELECT 1 FROM doubts WHERE doubts.originid = registered.id AND doubts.decision = '' AND (registered.checked = 0 OR doubts.decidedat > 0)) THEN 1 ELSE 0 END as doubt, " +
                        "registered.transactionid, " +
                        "registered.pubkey, " +
                        "registered.hex, " +
                        "registered.domain, " +
                        "DATE_FORMAT(registered.date, '%Y-%m-%d %H:%i') as date," + 
                        "registered.comments",
    "media":            "mediafiles.id, " +
                        "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' and banned.active = '1') THEN 1 ELSE 0 END as banned, " +
                        "mediafiles.checked, " +
                        "mediafiles.active, " +
                        "mediafiles.visibility, " +
                        "mediafiles.nsfw, " +
                        "(SELECT transactions.paid FROM transactions WHERE mediafiles.transactionid = transactions.id LIMIT 1) as paid, " +
                        "(SELECT transactions.satoshi FROM transactions WHERE mediafiles.transactionid = transactions.id LIMIT 1) as satoshi, " +
                        "mediafiles.transactionid, " +
                        "(SELECT registered.username FROM registered WHERE mediafiles.pubkey = registered.hex LIMIT 1) as username, " +
                        "(SELECT registered.pubkey FROM registered WHERE mediafiles.pubkey = registered.hex LIMIT 1) as npub, " +
                        "mediafiles.pubkey, " +
                        "mediafiles.filename, " +
                        "mediafiles.mimetype, " +
                        "mediafiles.original_hash, " +
                        "mediafiles.hash, " +
                        "mediafiles.status, " +
                        "mediafiles.dimensions, " +
                        "ROUND(mediafiles.filesize / 1024 / 1024, 2) as 'filesize', " +
                        // filesize is in MB here; the v8 dashboard shows the exact size.
                        "mediafiles.filesize as 'filebytes', " +
                        "DATE_FORMAT(mediafiles.date, '%Y-%m-%d %H:%i') as date, " +
                        "mediafiles.comments",
    "lightning":        "lightning.id, " +
                        "lightning.active, " +
                        "lightning.checked, " +
                        "lightning.pubkey, " +
                        "lightning.lightningaddress, " +
                        "lightning.comments",
    "domains":          "domains.id, " +
                        "domains.active, " +
                        "domains.checked, " +
                        "domains.requireinvite, " +
                        "domains.requirepayment, " +
                        "domains.maxsatoshi, " +
                        "domains.domain, " +
                        "domains.comments",
    "payments":         "transactions.id, " +
                        "transactions.type, " +
                        "transactions.accountid, " +
                        "transactions.paymentrequest, " +
                        "transactions.paymenthash, " +
                        "transactions.satoshi, " +
                        "transactions.paid, " +
                        "DATE_FORMAT(transactions.createddate, '%Y-%m-%d %H:%i') as createddate, " +
                        " DATE_FORMAT(expirydate, '%Y-%m-%d %H:%i') as expirydate, " +
                        "DATE_FORMAT(transactions.paiddate, '%Y-%m-%d %H:%i') as paiddate, " +
                        "transactions.comments",
    "banned":           "banned.id, " +
                        "banned.active, " +
                        "banned.category, " +
                        "banned.originid, " +
                        "banned.origintable, " +
                        "COALESCE(  (SELECT mediafiles.filename FROM mediafiles WHERE mediafiles.id = banned.originid and banned.origintable = 'mediafiles' LIMIT 1), " +
                        "           (SELECT registered.hex FROM registered WHERE registered.id = banned.originid and banned.origintable = 'registered' LIMIT 1)," +
                        "           (SELECT ips.ip FROM ips WHERE ips.id = banned.originid and banned.origintable = 'ips' LIMIT 1), " +
                        "           (SELECT pubkeys.hex FROM pubkeys WHERE pubkeys.id = banned.originid and banned.origintable = 'pubkeys' LIMIT 1), " +
                        "           (SELECT events.event_id FROM events WHERE events.id = banned.originid and banned.origintable = 'events' LIMIT 1) " +
                        "         ) as originkey, " +
                        "banned.createddate, " +
                        // Formatted here so the UTC text stored in the column
                        // travels as text: a raw datetime comes back as a Date and
                        // gets reinterpreted in the timezone of whoever reads it.
                        "DATE_FORMAT(banned.reported, '%Y-%m-%d %H:%i') as reported, " +
                        // The "unreported" filter needs something it can compare.
                        // dbSelectModuleData concatenates `field = 'value'` into the
                        // WHERE, so IS NULL has to arrive as a 0/1 column, the same
                        // trick the banned flag of the other tables uses.
                        "CASE WHEN banned.reported IS NULL THEN 0 ELSE 1 END as isreported, " +
                        "banned.reportref, " +
                        // Who decided it: a person in the dialog, or the CSAM / SERVICE_ABUSE
                        // cascade (lib/security/cascade.ts), whose reason always starts like this.
                        "CASE WHEN banned.reason LIKE 'Cascade from banned media%' THEN 'cascade' ELSE 'manual' END as origin, " +
                        // Files the banned pubkey has uploaded, to spot the big accounts.
                        // pubkeys.hex is utf8mb4 and mediafiles.pubkey latin1: the CONVERT
                        // goes on the pubkeys side so idx_pubkey on mediafiles stays usable.
                        "CASE WHEN banned.origintable IN ('pubkeys', 'registered') THEN (SELECT COUNT(*) FROM mediafiles WHERE mediafiles.pubkey = COALESCE(" +
                        "   (SELECT registered.hex FROM registered WHERE registered.id = banned.originid AND banned.origintable = 'registered' LIMIT 1), " +
                        "   (SELECT CONVERT(pubkeys.hex USING latin1) FROM pubkeys WHERE pubkeys.id = banned.originid AND banned.origintable = 'pubkeys' LIMIT 1))) END as files, " +
                        "banned.reason ",
    "register":         "invitations.id, " +
                        "invitations.active, " +
                        "invitations.code, " +
                        "invitations.domain, " +
                        "(SELECT CONCAT(r.username, '@', r.domain) FROM registered r WHERE r.id = invitations.originid) as origin, " +
                        "(SELECT CONCAT(r.username, '@', r.domain) FROM registered r WHERE r.id = invitations.inviteeid) as usedby, " +
                        "CASE WHEN invitations.inviteeid IS NULL AND invitations.inviteedate IS NULL AND invitations.active = '1' THEN 1 ELSE 0 END as unused, " +
                        "invitations.originid, " +
                        "invitations.inviteeid, " +
                        "DATE_FORMAT(invitations.createdate, '%Y-%m-%d %H:%i') as createdate, " +
                        "DATE_FORMAT(invitations.inviteedate, '%Y-%m-%d %H:%i') as inviteedate, " +
                        "invitations.comments",
    "ips":              "ips.id, " +
                        "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(ips.id AS CHAR) AND banned.origintable = 'ips' and banned.active = '1') THEN 1 ELSE 0 END as banned, " +
                        "ips.active, " +
                        "ips.checked, " +
                        "ips.ip, " +
                        "DATE_FORMAT(FROM_UNIXTIME(ips.firstseen /1000), '%Y-%m-%d %H:%i') as firstseen, " +
                        "DATE_FORMAT(FROM_UNIXTIME(ips.lastseen /1000), '%Y-%m-%d %H:%i') as lastseen, " +
                        "ips.reqcount, " +
                        "ips.infractions, " +
                        "ips.comments",
    "relay":            "events.id, " +
                        "events.active, " +
                        "events.checked, " +
                        "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(events.id AS CHAR) AND banned.origintable = 'events' and banned.active = '1') THEN 1 ELSE 0 END as banned, " +
                        "events.event_id, " +
                        "events.pubkey, " +
                        "events.kind, " +
                        "(SELECT COALESCE(GROUP_CONCAT(CONCAT(eventtags.tag_name, ' : ', eventtags.tag_value) SEPARATOR ', '), '') FROM eventtags WHERE eventtags.event_id = events.event_id) as tags, " +
                        "events.content, " +
                        "events.created_at, " +
                        "events.received_at, " + 
                        "events.comments",
    "filetypes":        "filetypes.id, " +
                        "filetypes.active, " +
                        "filetypes.original_mime, " +
                        "filetypes.original_extension, " +
                        "filetypes.converted_mime, " +
                        "filetypes.converted_extension, " +
                        "filetypes.comments",
    // payload is left out on purpose: it can be a fat JSON blob and the listing
    // never shows it. createddate / sentdate go out raw, the audit layer owns
    // their storage format.
    "auditlog":         "auditlog.id, " +
                        "auditlog.active, " +
                        "auditlog.eventtype, " +
                        "auditlog.origintable, " +
                        "auditlog.originid, " +
                        "auditlog.actor, " +
                        "auditlog.source, " +
                        "auditlog.previous_value, " +
                        "auditlog.new_value, " +
                        "auditlog.reason, " +
                        "auditlog.tenant, " +
                        "auditlog.pubkey, " +
                        "auditlog.ip, " +
                        "auditlog.filehash, " +
                        "auditlog.notified, " +
                        "auditlog.channel, " +
                        "auditlog.status, " +
                        "auditlog.attempts, " +
                        "auditlog.lasterror, " +
                        "auditlog.createddate, " +
                        "auditlog.sentdate"
};

export { allowedTableNames,
         allowedFieldNames,
         allowedFieldNamesAndValues,
         moduleDataReturnMessage,
         ModuleDataTables,
         moduleDataSelectFields,
         moduleDataWhereFields,
         moduleDataKeys,
         moduleDataIndex,
         recordKeyFields,
         banCategories,
         banCategoryNames,
         mediaModerationSelectFields,
         mediaModerationStatus,
         mediaModerationStatusFacets,
         mediaModerationFacetKeys,
         mediaModerationFacet,
         mediaModerationFacets,
         mediaModerationNsfwFields,
         mediaModerationFilters,
         notificationStatusRow };