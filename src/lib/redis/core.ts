import { createClient, RedisClientType } from "redis";
import { RedisConfig } from "../../interfaces/redis.js";
import { getConfig, setConfig } from "../config/core.js";

class RedisService {
  private client: RedisClientType;
  private instancePrefix: string;
  private defaultDB: 0 | 1 | 2;

  constructor(config: RedisConfig) {
    this.defaultDB = config.defaultDB ?? 0;

    this.client = createClient({
      url: `redis://${config.user}:${config.password}@${config.host}:${config.port}`,
      database: this.defaultDB,
      socket: {
        connectTimeout: 5000,
      }
    });

    this.instancePrefix = '';
  }

  private withPrefix(key: string): string {
    return `${this.instancePrefix}:${key}`;
  }

  private _initialized = false;

  public async init(isolated : boolean = false): Promise<boolean> {
    if (this._initialized) return true;

    if (isolated) {
      this.instancePrefix = `ns:${await getInstancePrefix()}:${Math.random().toString(36).substring(2, 10)}`;
    } else {
      this.instancePrefix = `ns:${await getInstancePrefix()}`;
    }
  
    if (!this.instancePrefix) return false;

    if (this.client.isOpen) {
      return true;
    }
  
    try {
      await this.client.connect();
    } catch (err) {
      console.error("Redis - Could not connect:", err);
      return false;
    }
    await this.flushInstanceKeys();
    this._initialized = true;
    return true;
  }

  public async delByPattern(pattern: string): Promise<number> {
    try {
      let cursor = 0;
      let deleted = 0;
      const matchPattern = `${this.instancePrefix}:${pattern}`;

      do {
        const result = await this.client.scan(cursor, { MATCH: matchPattern, COUNT: 100 });
        cursor = result.cursor;

        if (result.keys.length > 0) {
          await this.client.del(result.keys);
          deleted += result.keys.length;
        }
      } while (cursor !== 0);

      return deleted;

    } catch (error) {
      return 0;
    }
  }

  /**
   * Drops every key that names one of these files, in a single SCAN pass.
   * delByPattern costs one full scan per file; this is for many files at once
   * (a whole uploader's media). Keys are matched on the substring, so the
   * host-prefixed and `-undefined` variants of the serve cache go too.
   */
  public async delByFilenames(filenames: string[]): Promise<number> {
    const names = filenames.filter(name => !!name);
    if (names.length == 0) return 0;
    try {
      let cursor = 0;
      let deleted = 0;
      do {
        const result = await this.client.scan(cursor, { MATCH: `${this.instancePrefix}:*`, COUNT: 1000 });
        cursor = result.cursor;
        const doomed = result.keys.filter(key => names.some(name => key.includes(name)));
        if (doomed.length > 0) {
          await this.client.del(doomed);
          deleted += doomed.length;
        }
      } while (cursor !== 0);
      return deleted;
    } catch (error) {
      return 0;
    }
  }

  // Only this instance's keys in this database. FLUSHALL took every database
  // with it: rate windows, anti-replay markers, login codes, the DM counter.
  public async flushAll(): Promise<boolean> {
    return await this.flushInstanceKeys();
  }

  public async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(this.withPrefix(key));
    } catch (error) {
      return null;
    }
  }

  public async getJSON<T>(key: string): Promise<T | null> {
    try {
      const data = await this.get(key);
      if (!data) return null;
      return JSON.parse(data) as T;
    } catch (error) {
      return null;
    }
  }

  public async set(key: string, value: string, options: { EX?: number } = {}): Promise<boolean> {
    try {
      await this.client.set(this.withPrefix(key), value, options);
      return true;
    } catch (error) {
      return false;
    }
  }

  // Many keys, same value and TTL, in one round trip per chunk (a reload of
  // thousands of keys one SET at a time is thousands of round trips).
  public async setMany(keys: string[], value: string, options: { EX?: number } = {}): Promise<boolean> {
    try {
      for (let i = 0; i < keys.length; i += 1000) {
        const multi = this.client.multi();
        for (const key of keys.slice(i, i + 1000)) multi.set(this.withPrefix(key), value, options);
        await multi.exec();
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  public async setNX(key: string, value: string, expireSeconds: number): Promise<boolean> {
    try {
      const result = await this.client.set(this.withPrefix(key), value, { EX: expireSeconds, NX: true });
      return result === "OK";
    } catch (error) {
      return false;
    }
  }

  public async del(key: string): Promise<boolean> {
    try {
      const result = await this.client.del(this.withPrefix(key));
      return result > 0;
    } catch (error) {
      return false;
    }
  }

  public async hashGetAll(key: string): Promise<Record<string, string>> {
    try {
      return await this.client.hGetAll(this.withPrefix(key));
    } catch (error) {
      return {};
    }
  }

  public async hashGet(key: string, field: string): Promise<string | null> {
    try {
      const result = await this.client.hGet(this.withPrefix(key), field);
      return result === undefined ? null : result;
    } catch (error) {
      return null;
    }
  }

  public async hashSet(key: string, fields: Record<string, string | number>, timeWindow: number = 0): Promise<boolean> {
    try {
      if (timeWindow > 0) {
        // Sent in the same tick, both travel in one round trip.
        await Promise.all([
          this.client.hSet(this.withPrefix(key), fields),
          this.client.expire(this.withPrefix(key), timeWindow),
        ]);
      } else {
        await this.client.hSet(this.withPrefix(key), fields);
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  // Counter that lives expireSeconds from its first increment.
  public async incrementWithExpire(key: string, expireSeconds: number): Promise<number | null> {
    try {
      const prefixedKey = this.withPrefix(key);
      const count = await this.client.incr(prefixedKey);
      if (count == 1) await this.client.expire(prefixedKey, expireSeconds);
      return count;
    } catch (error) {
      return null;
    }
  }

  public async hashIncrementBy(key: string, field: string, increment: number): Promise<number | null> {
    try {
      return await this.client.hIncrBy(this.withPrefix(key), field, increment);
    } catch (error) {
      return null;
    }
  }

  public async scanKeys(pattern: string): Promise<string[]> {
    try {
      let cursor = 0;
      const keys: string[] = [];
      const fullPattern = `${this.instancePrefix}:${pattern}`;

      do {
        const result = await this.client.scan(cursor, { MATCH: fullPattern, COUNT: 100 });
        cursor = result.cursor;
        const prefix = `${this.instancePrefix}:`;
        keys.push(...result.keys.map(k => k.startsWith(prefix) ? k.slice(prefix.length) : k));
      } while (cursor !== 0);

      return keys;
    } catch (error) {
      return [];
    }
  }

  public async slidingWindowIncrement(key: string, now: number, windowMs: number, expireSeconds: number): Promise<number> {
    try {
      const prefixedKey = this.withPrefix(key);
      const pipeline = this.client.multi();
  
      pipeline.zRemRangeByScore(prefixedKey, 0, now - windowMs);
      pipeline.zAdd(prefixedKey, { score: now, value: now.toString() });
      pipeline.zCard(prefixedKey);
      pipeline.expire(prefixedKey, expireSeconds);
  
      const results = await pipeline.exec();
      const count = (results && typeof results[2] === "number") ? results[2] : 0;
  
      return count;
    } catch (error) {
      return 0;
    }
  }

  // slidingWindowIncrement plus the read of a hash and of the window's oldest
  // entry, in one round trip: what the IP gate needs on every request.
  // A failed command counts as 0, as in slidingWindowIncrement.
  public async slidingWindowIncrementWithHash(key: string, now: number, windowMs: number, expireSeconds: number, hashKey: string): Promise<{ count: number, oldest: number, hash: Record<string, string> }> {
    try {
      const prefixedKey = this.withPrefix(key);

      // Commands sent in the same tick go out together and keep their order. No
      // MULTI: nothing here needs to be atomic, and it costs two commands more
      // and a transaction object per request.
      const [, , count, , first, hash] = await Promise.all([
        this.client.zRemRangeByScore(prefixedKey, 0, now - windowMs),
        this.client.zAdd(prefixedKey, { score: now, value: now.toString() }),
        this.client.zCard(prefixedKey),
        this.client.expire(prefixedKey, expireSeconds),
        this.client.zRange(prefixedKey, 0, 0),
        this.client.hGetAll(this.withPrefix(hashKey)),
      ]);

      return { count: typeof count === "number" ? count : 0, oldest: first.length > 0 ? Number(first[0]) : 0, hash: hash || {} };
    } catch (error) {
      return { count: 0, oldest: 0, hash: {} };
    }
  }

  // How many of these keys exist, in one round trip. null when Redis didn't answer.
  public async countExisting(keys: string[]): Promise<number | null> {
    if (keys.length == 0) return 0;
    try {
      return await this.client.exists(keys.map(key => this.withPrefix(key)));
    } catch (error) {
      return null;
    }
  }

  public async slidingWindowOldest(key: string): Promise<number> {
    try {
      const prefixedKey = this.withPrefix(key);
      const res = await this.client.zRange(prefixedKey, 0, 0);
      return res.length > 0 ? Number(res[0]) : 0;
    } catch (error) {
      return 0;
    }
  }

  // Keys outside the instance namespace, which init() flushes on every start: for
  // what must outlive a restart (the Cloudflare purge queue).
  private durableKey(key: string): string {
    return `durable:${this.instancePrefix}:${key}`;
  }

  // Counter that lives windowMs from its first increment, and how long it has left.
  public async durableIncrement(key: string, windowMs: number): Promise<{ count: number, left: number } | null> {
    try {
      const script = "local n = redis.call('INCR', KEYS[1]) " +
        "if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end " +
        "return { n, redis.call('PTTL', KEYS[1]) }";
      const [count, left] = await this.client.eval(script, { keys: [this.durableKey(key)], arguments: [String(windowMs)] }) as number[];
      return { count: Number(count), left: Number(left) };
    } catch (error) {
      return null;
    }
  }

  // One less, never under zero nor on a counter that has ended.
  public async durableDecrement(key: string): Promise<boolean> {
    try {
      const script = "if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then redis.call('DECR', KEYS[1]) end return 1";
      await this.client.eval(script, { keys: [this.durableKey(key)], arguments: [] });
      return true;
    } catch (error) {
      return false;
    }
  }

  public async durableDel(key: string): Promise<boolean> {
    try {
      await this.client.del(this.durableKey(key));
      return true;
    } catch (error) {
      return false;
    }
  }

  // onlyNew keeps the score of a member already there (ZADD NX).
  public async durableZAdd(key: string, members: { score: number, value: string }[], onlyNew: boolean = false): Promise<boolean> {
    if (members.length == 0) return true;
    try {
      for (let i = 0; i < members.length; i += 1000) {
        const chunk = members.slice(i, i + 1000);
        if (onlyNew) await this.client.zAdd(this.durableKey(key), chunk, { NX: true });
        else await this.client.zAdd(this.durableKey(key), chunk);
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  // Members with a score up to maxScore, lowest first.
  public async durableZDue(key: string, maxScore: number, count: number): Promise<string[]> {
    try {
      return await this.client.zRangeByScore(this.durableKey(key), "-inf", maxScore, { LIMIT: { offset: 0, count } });
    } catch (error) {
      return [];
    }
  }

  public async durableZRem(key: string, members: string[]): Promise<boolean> {
    if (members.length == 0) return true;
    try {
      for (let i = 0; i < members.length; i += 1000) await this.client.zRem(this.durableKey(key), members.slice(i, i + 1000));
      return true;
    } catch (error) {
      return false;
    }
  }

  public async durableZCard(key: string): Promise<number> {
    try {
      return await this.client.zCard(this.durableKey(key));
    } catch (error) {
      return 0;
    }
  }

  public async durableHashGetAll(key: string): Promise<Record<string, string>> {
    try {
      return await this.client.hGetAll(this.durableKey(key));
    } catch (error) {
      return {};
    }
  }

  public async durableHashGet(key: string, fields: string[]): Promise<(string | null)[]> {
    if (fields.length == 0) return [];
    try {
      return (await this.client.hmGet(this.durableKey(key), fields)).map(value => value ?? null);
    } catch (error) {
      return fields.map(() => null);
    }
  }

  public async durableHashSet(key: string, fields: Record<string, string>): Promise<boolean> {
    if (Object.keys(fields).length == 0) return true;
    try {
      await this.client.hSet(this.durableKey(key), fields);
      return true;
    } catch (error) {
      return false;
    }
  }

  public async durableHashDel(key: string, fields: string[]): Promise<boolean> {
    if (fields.length == 0) return true;
    try {
      for (let i = 0; i < fields.length; i += 1000) await this.client.hDel(this.durableKey(key), fields.slice(i, i + 1000));
      return true;
    } catch (error) {
      return false;
    }
  }

  // A lease only one process holds: taken when free, renewed by its owner, lost when it lapses.
  public async durableLease(key: string, owner: string, ttlSeconds: number): Promise<boolean> {
    try {
      const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end " +
        "if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 end return 0";
      const result = await this.client.eval(script, { keys: [this.durableKey(key)], arguments: [owner, String(ttlSeconds * 1000)] });
      return Number(result) == 1;
    } catch (error) {
      return false;
    }
  }

  private async flushInstanceKeys(): Promise<boolean> {
    try {
      let cursor = 0;
      const matchPattern = `${this.instancePrefix}:*`; 
  
      do {
        const result = await this.client.scan(cursor, { MATCH: matchPattern, COUNT: 100 });
        cursor = result.cursor;
  
        if (result.keys.length > 0) {
          await this.client.del(result.keys);
        }
      } while (cursor !== 0);
  
      return true;
  
    } catch (error) {
      return false;
    }
  }

}

const getInstancePrefix = async (domain : string = ""): Promise<string> => {
  const configPrefix = getConfig(domain, ["redis", "instancePrefix"]);

  if (!configPrefix || configPrefix.length < 8) {
    const newPrefix = Math.random().toString(36).substring(2, 10);

    if (await setConfig(domain, ["redis", "instancePrefix"], newPrefix)) {
      return newPrefix;
    }

    return "";
  }

  return configPrefix;
}

export { RedisService };