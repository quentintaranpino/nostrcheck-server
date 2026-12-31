import { RowDataPacket } from "mysql2";

interface DomainsTableStructure extends RowDataPacket{
	id: string;
	domain: string;
	active: string;
	checked: string;
	requireinvite: string;
	requirepayment: string;
	maxsatoshi: string;
	comments: string;
}

const domainsTableFields : DomainsTableStructure = {
	"id" : "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	"domain" : "varchar(50) NOT NULL",
	"active" : "boolean NOT NULL DEFAULT 0",
	"checked" : "boolean NOT NULL DEFAULT 0",
	"requireinvite" : "boolean NOT NULL DEFAULT 0",
	"requirepayment" : "boolean NOT NULL DEFAULT 0",
	"maxsatoshi" : "int(11) NOT NULL DEFAULT 0",
	"comments" : "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
} 

interface LightningTableStructure extends RowDataPacket {
	id: string;
	active : string;
	checked: string;
	pubkey: string;
	lightningaddress: string;
	comments: string;
}

const lightningTableFields: LightningTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	active: "boolean NOT NULL DEFAULT 1",
	checked: "boolean NOT NULL DEFAULT 0",
	pubkey: "varchar(64) NOT NULL",
	lightningaddress: "varchar(50) NOT NULL",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},

};

interface MediafilesTableStructure extends RowDataPacket {
	id: string;
	pubkey: string;
	filename: string;
	mimetype: string;
	original_hash: string;
	hash: string;
	status: string;
	percentage: string;
	visibility: string;
	active: string;
	date: string;
	ip_address: string;
	magnet: string;
	blurhash: string;
	dimensions: string;
	filesize: string;
	comments: string;
	checked: string;
	nsfw: string;
	transactionid: string;
	localPath: string;
	banid: string;
	held: string;
	type: string;
}

const mediafilesTableFields: MediafilesTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	pubkey: "varchar(64) NOT NULL",
	filename: "varchar(128) NOT NULL",
	mimetype: "varchar(64) NOT NULL",
	original_hash: "varchar(64)",
	hash: "varchar(64)",
	status: "varchar(10) NOT NULL",
	percentage: "int(3) NOT NULL DEFAULT 0",
	visibility: "boolean NOT NULL DEFAULT 0",
	active: "boolean NOT NULL DEFAULT 0",
	date: "datetime NOT NULL",
	ip_address: "varchar(64) NOT NULL",
	magnet: "varchar(512)",
	blurhash: "varchar(256)",
	dimensions: "varchar(15)",
	filesize: "bigint unsigned NOT NULL DEFAULT 0",
	comments: "varchar(150)",
	checked: "boolean NOT NULL DEFAULT 0",
	// Reviewed and legal, but not for the shop window. Independent from
	// visibility (which belongs to the uploader): an nsfw file stays out of every
	// public listing even with visibility = 1, and is still served by direct URL.
	nsfw: "boolean NOT NULL DEFAULT 0",
	transactionid: "int(11)",
	localPath: "varchar(4)",
	banid: "int(11)",
	// Uploaded by a guest through a Tor exit: not served until moderation checks it.
	held: "boolean NOT NULL DEFAULT 0",
	type: "varchar(15)",
	_indexes: [
		"INDEX idx_filename_hash_pubkey (filename, original_hash, pubkey)",
		"INDEX idx_filename (filename)",
		"INDEX idx_original_hash (original_hash)",
		// Blossom looks blobs up by the hash of the served bytes (GET / HEAD / DELETE /<sha256>).
		"INDEX idx_hash (hash)",
		"INDEX idx_filename_original_hash (filename, original_hash)",
		"INDEX idx_localPath (localPath)",
		"INDEX idx_checked (checked)",
		"INDEX idx_checked_active (checked, active)",
		"INDEX idx_public_id (active, visibility, checked, id)",
		// Public listings now carry a fourth flag. New name rather than a change
		// to idx_public_id: checkAndCreateIndexes only ever adds missing indexes,
		// it never redefines one that already exists.
		"INDEX idx_public_nsfw_id (active, visibility, checked, nsfw, id)",
		// Leading nsfw, for the moderation gallery bucket.
		"INDEX idx_nsfw (nsfw)",
		// The moderation gallery filters by uploader and by mimetype, and without
		// these two it scans the whole table for both.
		//
		// Simple and not composite with checked, on purpose. Every gallery query
		// ends in ORDER BY id DESC with an id keyset, and in InnoDB a secondary
		// index already carries the primary key as its row locator, so (pubkey) is
		// physically (pubkey, id) and the optimizer can use that suffix for the
		// ordering. Adding checked instead would help only the checked = 1 bucket:
		// "pending" filters checked <> 1 (an inequality, so nothing after it in the
		// index is usable) and the active / nsfw / banned buckets don't mention
		// checked at all. With three distinct values over ~280k rows its
		// selectivity after a pubkey equality is nil, so it would be a composite
		// that never pays for itself.
		//
		// mimetype is also queried as a prefix range (LIKE 'image/%'), and no
		// column after a range can be used either, which rules out
		// (mimetype, checked) for the filter that gets used most.
		//
		// Neither one overlaps what is already there: no existing index on this
		// table starts with pubkey or mimetype (idx_filename_hash_pubkey has pubkey
		// third, which a lookup cannot use).
		"INDEX idx_pubkey (pubkey)",
		"INDEX idx_mimetype (mimetype)",
		// The moderation gallery's date window resolves its id bounds with
		// MIN(id)/MAX(id) over a date range; without this index each of those
		// probes is a full scan.
		"INDEX idx_date (date)"
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface MediatagsTableStructure extends RowDataPacket {
	id: string;
	fileid: string;
	tag: string;
	_indexes: string[];
}

const mediatagsTableFields: MediatagsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	fileid: "int(11) NOT NULL",
	tag: "varchar(64) NOT NULL",
	_indexes: [
		"UNIQUE INDEX idx_fileid_tag (fileid, tag)",
		"INDEX idx_tag_fileid (tag, fileid)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface RegisteredTableStructure extends RowDataPacket{
	id: string;
	pubkey: string;
	hex: string;
	username: string;
	password: string;
	domain: string;
	active: string;
	date: string;
	allowed: string;
	authkey: string;
	comments: string;
	checked: string;
	balance: string;
	transactionid: string;
	banid: string;
	pendingotc: string;
	sessionsfrom: string;
}

const registeredTableFields: RegisteredTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	pubkey: "varchar(64) NOT NULL",
	hex: "varchar(64) NOT NULL",
	username: "varchar(64) NOT NULL",
	password: "varchar(100) NOT NULL",
	domain: "varchar(50) NOT NULL",
	active: "boolean NOT NULL DEFAULT 0",
	date: "datetime NOT NULL",
	allowed: "boolean NOT NULL DEFAULT 0",
	authkey: "varchar(64)",
	comments: "varchar(150)",
	checked: "boolean NOT NULL DEFAULT 0",
	balance: "int(11) NOT NULL DEFAULT 0",
	transactionid: "int(11)",
	banid: "int(11)",
	pendingotc: "boolean NOT NULL DEFAULT 0",
	sessionsfrom: "bigint(20) NOT NULL DEFAULT 0",
	_indexes: [
		"UNIQUE INDEX idx_pubkey_domain (pubkey, hex, domain)",
		"INDEX idx_hex (hex)"
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface TransactionsTableStructure extends RowDataPacket {
	id: string;
	type: string;
	accountid: string;
	paymentrequest: string;
	satoshi: string;
	paid: string;
	createddate: string;
	expirydate: string;
	paiddate: string;
	comments: string;
}

const transactionsTableFields: TransactionsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	type: "varchar(10) NOT NULL",
	accountid: "varchar(12) NOT NULL",
	paymentrequest: "varchar(1637)",
	paymenthash: "varchar(64)",
	satoshi: "int(11) NOT NULL",
	paid: "boolean NOT NULL DEFAULT 0",
	preimage: "varchar(64)",
	createddate: "datetime NOT NULL",
	expirydate: "datetime NOT NULL",
	paiddate: "datetime",
	comments: "varchar(150)",
	_indexes: [
		"INDEX idx_transactions_id (id)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface LedgerTableStructure extends RowDataPacket {
	id: string;
	accountid: string;
	transactionid : string;
	debit: string;
	credit: string;
	createddate: string;
	comments: string;
}

const ledgerTableFields: LedgerTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	accountid: "int(12) NOT NULL",
	transactionid: "int(11) NOT NULL",
	debit: "int(11) NOT NULL",
	credit: "int(11) NOT NULL",
	createddate: "datetime NOT NULL",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};

interface AccountsTableStructure extends RowDataPacket {
	id: string;
	accountid: string;
	active: string;
	accountname: string;
	accounttype: string;
	createddate: string;
	comments: string;
}

const accountsTableFields: AccountsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	accountid: "int(12) NOT NULL",
	active: "boolean NOT NULL DEFAULT 0",
	accountname: "varchar(50) NOT NULL",
	accounttype: "varchar(50) NOT NULL",
	createddate: "datetime NOT NULL",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};


interface BannedTableStructure extends RowDataPacket{
	id: string;
	active: string;
	originid: string;
	origintable: string
	createddate: string;
	category: string;
	reason: string;
	reported: string;
	reportref: string;
}

const bannedTableFields: BannedTableStructure = {
	"id" : "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	"active" : "boolean NOT NULL DEFAULT 1",
	"originid" : "varchar(11) NOT NULL",
	"origintable" : "varchar(50) NOT NULL",
	"createddate" : "bigint NOT NULL",
	// Why the ban exists, as one of a closed set: CSAM, ILLEGAL, VIOLENCE,
	// QUESTIONABLE, OTHER. Before this column the category lived inside the reason
	// text, which produced 32 spellings for five real categories (typos included)
	// and made grouping impossible.
	"category" : "varchar(20)",
	// Free comment, still optional. It no longer has to carry the category.
	"reason" : "varchar(150)",
	// When the object was reported to an authority. NULL means not reported yet,
	// which is the operator's to-do list. Reporting adds to the ban, it does not
	// replace it, so `active` is untouched by it.
	//
	// datetime in UTC like auditlog, not epoch seconds like createddate above: an
	// evidence date must not depend on the timezone of the box, and createddate
	// stays as it is because 488 existing rows are stored that way.
	"reported" : "datetime",
	// Reference of the filing ("Policía Nacional, denuncia 12345", "NCMEC
	// CyberTipline 987654"). Its own column and not `reason`, which is why the ban
	// exists and answers a different question.
	"reportref" : "varchar(150)",
	_indexes: [
		"INDEX idx_origin (originid, origintable, active)",
		// No index on category or reported on purpose: the whole table is 488 rows
		// and only grows one moderation decision at a time, so filtering or
		// grouping by them is a scan of a few hundred rows. An index here would be
		// rent paid for nothing.
	],
	constructor: {
		name: 'RowDataPacket',
	},
}

/**
 * Audit trail of the life cycle of a record: one row per state change, saying
 * what happened, when (UTC), to which file or user, who did it (`actor`), where
 * the change came from (`source`) and what the value went from and to.
 *
 * Some of those events also have to reach the operator. Those carry `notified = 1`
 * and the delivery columns (`channel`, `status`, `attempts`, `lasterror`,
 * `sentdate`), which stay NULL on rows that are only audited. Notification is an
 * attribute of an event, not the reason the row exists.
 *
 * `payload` is the structured record of the event; on notifiable rows it holds
 * the exact bytes that were signed and sent, so the HMAC stays verifiable
 * afterwards.
 */
interface AuditlogTableStructure extends RowDataPacket{
	id: string;
	active: string;
	eventtype: string;
	origintable: string;
	originid: string;
	tenant: string;
	actor: string;
	source: string;
	pubkey: string;
	ip: string;
	filehash: string;
	previous_value: string;
	new_value: string;
	reason: string;
	payload: string;
	notified: string;
	channel: string;
	status: string;
	attempts: string;
	lasterror: string;
	createddate: string;
	sentdate: string;
}

const auditlogTableFields: AuditlogTableStructure = {
	"id" : "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	"active" : "boolean NOT NULL DEFAULT 1",
	"eventtype" : "varchar(50) NOT NULL",
	"origintable" : "varchar(50) NOT NULL",
	"originid" : "varchar(64) NOT NULL",
	"tenant" : "varchar(64)",
	"actor" : "varchar(64)",
	"source" : "varchar(20)",
	"pubkey" : "varchar(64)",
	"ip" : "varchar(64)",
	"filehash" : "varchar(64)",
	"previous_value" : "varchar(255)",
	"new_value" : "varchar(255)",
	"reason" : "varchar(255)",
	"payload" : "TEXT",
	"notified" : "boolean NOT NULL DEFAULT 0",
	"channel" : "varchar(20)",
	"status" : "varchar(10)",
	"attempts" : "int(11) NOT NULL DEFAULT 0",
	"lasterror" : "varchar(255)",
	"createddate" : "datetime NOT NULL",
	"sentdate" : "datetime",
	_indexes: [
		// Timeline of one record, and the prefix serves the per-record lookups.
		"INDEX idx_auditlog_origin_created (origintable, originid, createddate)",
		// The notification queue: leading notified keeps the audit-only rows,
		// which are the bulk of the table, out of the sweep entirely.
		"INDEX idx_auditlog_delivery (notified, status, createddate)",
		// "everything this pubkey did", the other half of an audit question.
		"INDEX idx_auditlog_actor_created (actor, createddate)",
		// What the admins reviewed lately, for the dashboard overview.
		"INDEX idx_auditlog_source_created (source, createddate)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
}

interface IpsTableStructure extends RowDataPacket {
	id: string;
	active: string;
	checked: string;
	ip: string;
	firstseen: string;
	lastseen: string;
	reqcount: string;
	infractions: string;
	comments: string;
}

const ipsTableFields: IpsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	active: "boolean NOT NULL DEFAULT 1",
	checked: "boolean NOT NULL DEFAULT 0",
	ip: "varchar(64) NOT NULL UNIQUE",
	firstseen: "BIGINT NOT NULL",
	lastseen: "BIGINT NOT NULL",
	reqcount: "int(11) NOT NULL DEFAULT 0",
	infractions: "int(11) NOT NULL DEFAULT 0",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};

// Pubkeys that aren't registered but still need a row, so the ban system can point at them
// (NIP-86 banpubkey). A ban on one of these sets the same Redis key as a registered ban, so
// every isEntityBanned(pubkey, "registered") check covers it.
// relaymember (NIP-43): 1 = relay member, 0 = left or removed, NULL = the default (registered
// users are members, everyone else is not).
interface PubkeysTableStructure extends RowDataPacket {
	id: string;
	hex: string;
	createddate: string;
	relaymember: string;
	relaymemberdate: string;
	comments: string;
}

const pubkeysTableFields: PubkeysTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	hex: "varchar(64) NOT NULL UNIQUE",
	createddate: "bigint NOT NULL",
	relaymember: "boolean",
	relaymemberdate: "bigint",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};

interface FileTypesTableStructure extends RowDataPacket {
	id: string;
	active: string;
	original_mime : string;
	original_extension : string;
	converted_mime : string;
	converted_extension : string;
	comments: string;
}

const fileTypesTableFields: FileTypesTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	active: "boolean NOT NULL DEFAULT 1",
	original_mime: "varchar(64) NOT NULL",
	original_extension: "varchar(10) NOT NULL",
	converted_mime: "varchar(64) NOT NULL",
	converted_extension: "varchar(10) NOT NULL",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};


interface InvitationsTableStructure extends RowDataPacket {
	id: string;
	active: string;
	code: string;
	originid: string;
	inviteeid: string;
	domain: string;
	createdate: string;
	inviteedate: string;
	comments: string;
}

const invitationsTableFields: InvitationsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	active: "boolean NOT NULL DEFAULT 1",
	code: "varchar(32) NOT NULL",
	originid: "int(11) NOT NULL",
	inviteeid: "int(11)",
	// Where it can be used. Empty: on any domain, and to join the relay (NIP-43).
	domain: "varchar(50)",
	createdate: "datetime NOT NULL",
	inviteedate: "datetime",
	comments: "varchar(150)",
	constructor: {
		name: 'RowDataPacket',
	},
};

interface EventsTableStructure extends RowDataPacket {
	id: string;
	active: string;
	checked: string;
	event_id: string;
	pubkey: string;
	kind: string;
	created_at: string;
	content: string;
	sig: string;
	received_at: string;
	tenantid: string;
	comments: string;
}

const eventsTableFields: EventsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	active: "boolean NOT NULL DEFAULT 1",
	checked: "boolean NOT NULL DEFAULT 0",
	event_id: "varchar(64) NOT NULL UNIQUE",
	pubkey: "varchar(64) NOT NULL",
	kind: "int(11) NOT NULL",
	created_at: "BIGINT NOT NULL",
	content: "TEXT",
	sig: "varchar(128) NOT NULL",
	received_at: "BIGINT NOT NULL",
	tenantid: "int(11) NOT NULL",
	comments: "varchar(150)",
	_indexes: [
		"INDEX idx_pubkey_kind_created (pubkey, kind, created_at)",
		"INDEX idx_kind_created_at (kind, created_at)",
		"INDEX idx_active_id (active, id)",
		"INDEX idx_created_at (created_at)",
		"INDEX idx_active_checked (active, checked)",
		"INDEX idx_received_at (received_at)",
		"INDEX idx_active_created_event (active, created_at, event_id)"
	],
	// idx_pubkey is the prefix of idx_pubkey_kind_created and made the optimizer pick it for
	// authors + kinds; idx_active (two values) is covered by the three that start with active.
	_dropIndexes: [
		"idx_pubkey",
		"idx_active"
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface EventTagsTableStructure extends RowDataPacket {
	id: string;
	event_id: string;
	tag_name: string;
	tag_value: string;
	position: string;
	extra_values: string;
	created_at: string;
	full_value: string;
}

const eventTagsTableFields: EventTagsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	event_id: "varchar(64) NOT NULL",
	tag_name: "varchar(64) NOT NULL",
	tag_value: "varchar(512) NOT NULL",
	position: "int(11) NOT NULL DEFAULT 0",
	extra_values: "TEXT",
	// Copy of events.created_at, so "the newest N events with this tag" is read from
	// idx_tag_created without sorting every row of the tag. NULL on rows written before the
	// column existed until the backfill (lib/relay/tagbackfill.ts) reaches them, and for good
	// on tag rows whose event is gone.
	created_at: "BIGINT",
	// The whole value when it doesn't fit in tag_value (zap receipts carry the zap request in
	// a tag). tag_value keeps the first TAG_VALUE_MAX characters for the indexes. Without it the
	// event was rebuilt with the tag cut and its signature no longer matched.
	full_value: "MEDIUMTEXT",
	// idx_event_id and idx_eventtags_event_id were dropped: idx_event_group starts with event_id
	// and covers both. idx_tag_name_value (tag_name, tag_value(100)) is the start of
	// idx_tag_created and goes away once that one is built (see _dropIndexes). A UNIQUE (event_id, position) isn't created here because installs that
	// ran before 0.7.1.0170 may hold duplicate tag rows and the ALTER would fail at startup.
	_indexes: [
		"INDEX idx_event_group (event_id, tag_name, tag_value(100))",
		"INDEX idx_tag_created (tag_name, tag_value, created_at)"
	],
	// idx_tag_created holds the whole tag_value: after an equality on a prefix (tag_value(100))
	// MariaDB can't read the index in created_at order and sorts every row of the tag. In
	// utf8mb4 the key is 258 + 2050 + 9 bytes, under the 3072 of ROW_FORMAT DYNAMIC.
	// On a big table idx_tag_created is built once the backfill is done: one sorted build
	// instead of moving every row inside the index as its created_at is filled.
	_indexAfterJob: {
		idx_tag_created: "eventtags_created_at"
	},
	// Every query by tag_name (+ tag_value) is served by the start of idx_tag_created, but
	// only once it exists whole: until then idx_tag_name_value is what they run on.
	_dropIndexes: [
		{ name: "idx_tag_name_value", when: "idx_tag_created" }
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface EventMetadataTableStructure extends RowDataPacket {
    id: string;
    event_id: string;
    metadata_type: string;  
    metadata_value: string;
    position: string;
    extra_data: string; 
    created_at: string;
}

const eventMetadataTableFields: EventMetadataTableStructure = {
    id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
    event_id: "varchar(64) NOT NULL",
    metadata_type: "varchar(32) NOT NULL",
    metadata_value: "varchar(512) NOT NULL",
    position: "int(11) NOT NULL DEFAULT 0",
    extra_data: "JSON",
    created_at: "BIGINT NOT NULL",
    _indexes: [
        "INDEX idx_event_id (event_id)",
        "INDEX idx_metadata_type_value (metadata_type, metadata_value(100))",
        "INDEX idx_metadata_created (created_at)",
        "INDEX idx_compound (event_id, metadata_type, metadata_value(100))"
    ],
    constructor: {
        name: 'RowDataPacket',
    },
};

interface UserPrefsTableStructure extends RowDataPacket {
	id: string;
	registered_id: string;
	preferences: string;
	updated_at: string;
}
  
const userPreferencesTableFields: UserPrefsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	registered_id: "int(11) NOT NULL UNIQUE",
	preferences: "JSON NOT NULL",
	updated_at: "timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
	_indexes: [
		"INDEX idx_registered_id (registered_id)",],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface TenantConfigStructure extends RowDataPacket {
	id: string;
	domainid: string;
	config: string;
	updated_at: string;
}

const tenantConfigTableFields : TenantConfigStructure= {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	domainid: "int(11) NOT NULL UNIQUE",
	config: "JSON NOT NULL",
	updated_at: "timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
	_indexes: [
		"INDEX idx_domainid (domainid)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface JobStateTableStructure extends RowDataPacket {
	id: string;
	name: string;
	paused: string;
	done: string;
	state: string;
	updated_at: string;
}

// One row per long-running maintenance job (e.g. a backfill): where it is, whether it has
// finished, and a switch to pause it by hand (UPDATE jobstate SET paused = 1 WHERE name = ...).
const jobStateTableFields: JobStateTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	name: "varchar(64) NOT NULL UNIQUE",
	paused: "boolean NOT NULL DEFAULT 0",
	done: "boolean NOT NULL DEFAULT 0",
	state: "TEXT",
	updated_at: "timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
	constructor: {
		name: 'RowDataPacket',
	},
};

interface StorageQuotaTableStructure extends RowDataPacket {
	id: string;
	pubkey: string;
	extrabytes: string;
	paiduntil: string;
	updated_at: string;
}

// Extra storage a key paid for on top of the free quota (media.quota), one row per key.
// The extra counts while paiduntil is in the future; paying again replaces the row.
const storageQuotaTableFields: StorageQuotaTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	pubkey: "varchar(64) NOT NULL UNIQUE",
	extrabytes: "bigint(20) NOT NULL DEFAULT 0",
	paiduntil: "datetime",
	updated_at: "timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
	constructor: {
		name: 'RowDataPacket',
	},
};

interface MediaDownloadsTableStructure extends RowDataPacket {
	id: string;
	hash: string;
	day: string;
	downloads: string;
	_indexes?: string[];
}

// Downloads of a file (hash of the served bytes) per day, for the uploader's statistics;
// after three months, per month on its first day (lib/downloads.ts).
const mediaDownloadsTableFields: MediaDownloadsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	hash: "binary(32) NOT NULL",
	day: "date NOT NULL",
	downloads: "int(11) unsigned NOT NULL DEFAULT 0",
	_indexes: [
		"UNIQUE INDEX idx_hash_day (hash, day)",
		"INDEX idx_day (day)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface PageVisitsTableStructure extends RowDataPacket {
	id: string;
	day: string;
	kind: string;
	name: string;
	visits: string;
	_indexes?: string[];
}

// Visits to the pages per day (lib/visits.ts): numbers only. kind is "visitors", "page"
// (name says which), "from" (name is the site they came from), "hour", or "sale" (name is
// the domain and the step of a name with a price).
const pageVisitsTableFields: PageVisitsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	day: "date NOT NULL",
	kind: "varchar(10) NOT NULL",
	name: "varchar(100) NOT NULL DEFAULT ''",
	visits: "int(11) unsigned NOT NULL DEFAULT 0",
	_indexes: [
		"UNIQUE INDEX idx_day_kind_name (day, kind, name)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface RelayUsageTableStructure extends RowDataPacket {
	id: string;
	day: string;
	kind: string;
	name: string;
	amount: string;
	_indexes?: string[];
}

// Use of the relay per day (lib/relay/usage.ts): numbers only. name is the app or site,
// after the reason in "refused" and "hit".
const relayUsageTableFields: RelayUsageTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	day: "date NOT NULL",
	kind: "varchar(12) NOT NULL",
	name: "varchar(120) NOT NULL DEFAULT ''",
	amount: "bigint unsigned NOT NULL DEFAULT 0",
	_indexes: [
		"UNIQUE INDEX idx_day_kind_name (day, kind, name)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

interface DoubtsTableStructure extends RowDataPacket {
	id: string;
	originid: string;
	family: string;
	signs: string;
	reasons: string;
	gone: string;
	notes: string;
	decision: string;
	why: string;
	decidedat: string;
	verdict: string;
	opinion: string;
	asked: string;
	lookedat: string;
	_indexes?: string[];
}

// Addresses somebody should look at (lib/doubts.ts), written again on each look, and what was
// decided. originid is the id of the registered row, reasons is JSON, decision is DoubtDecision.
const doubtsTableFields: DoubtsTableStructure = {
	id: "int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY",
	originid: "int(11) NOT NULL",
	family: "int(11) NOT NULL DEFAULT 0",
	signs: "varchar(100) NOT NULL DEFAULT ''",
	reasons: "TEXT",
	gone: "int(11) NOT NULL DEFAULT 0",
	notes: "int(11) NOT NULL DEFAULT 0",
	followers: "int(11) NOT NULL DEFAULT 0",
	decision: "varchar(10) NOT NULL DEFAULT ''",
	why: "varchar(300) NOT NULL DEFAULT ''",
	decidedat: "bigint(20) NOT NULL DEFAULT 0",
	verdict: "varchar(20) NOT NULL DEFAULT ''",
	opinion: "varchar(300) CHARACTER SET utf8mb4 NOT NULL DEFAULT ''",
	asked: "varchar(64) NOT NULL DEFAULT ''",
	lookedat: "bigint(20) NOT NULL DEFAULT 0",
	_indexes: [
		"UNIQUE INDEX idx_originid (originid)",
	],
	constructor: {
		name: 'RowDataPacket',
	},
};

//If you add a new field that is substituting an old one, add it here
const newFieldcompatibility = [
	{ newfield: 'newFieldname', oldField: 'oldFiedName' },
];

  const databaseTables = [
	{"domains": domainsTableFields},
	{"lightning": lightningTableFields},
	{"mediafiles": mediafilesTableFields},
	{"mediatags": mediatagsTableFields},
	{"registered": registeredTableFields},
	{"transactions": transactionsTableFields},
	{"ledger": ledgerTableFields},
	{"accounts": accountsTableFields},
	{"banned": bannedTableFields},
	{"auditlog": auditlogTableFields},
	{"invitations": invitationsTableFields},
	{"ips": ipsTableFields},
	{"pubkeys": pubkeysTableFields},
	{"jobstate": jobStateTableFields},
	{"storagequota": storageQuotaTableFields},
	{"mediadownloads": mediaDownloadsTableFields},
	{"pagevisits": pageVisitsTableFields},
	{"relayusage": relayUsageTableFields},
	{"doubts": doubtsTableFields},
	{"events": eventsTableFields},
	{"eventtags": eventTagsTableFields},
	{"userprefs": userPreferencesTableFields},
	{"eventmetadata": eventMetadataTableFields},
	{"filetypes": fileTypesTableFields},
	{"tenantconfig": tenantConfigTableFields},
	
];

export {
	newFieldcompatibility,
	databaseTables
};	
	