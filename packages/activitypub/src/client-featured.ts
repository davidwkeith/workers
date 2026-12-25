/**
 * What the owner shows on the profile through the Mastodon client API: the tables
 * of the featured accounts and hashtags in the actor's Durable Object. The pinned
 * posts are in `client_interaction`.
 *
 * @see spec/packages/activitypub.md § Featured accounts and hashtags
 */

import { MAX_FEATURED_HASHTAGS } from "@dwk/mastodon-api";

import { hashtagKey } from "./hashtag.js";

/** A featured hashtag: its `hashtagKey`, and the name as the owner gave it. */
export type FeaturedTagRow = { id: number; tag: string; name: string };

export class ClientFeatured {
  readonly #sql: SqlStorage;

  /** The table `following` must be there. */
  constructor(sql: SqlStorage) {
    this.#sql = sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_featured_account (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL UNIQUE)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_featured_tag (
         id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL UNIQUE,
         name TEXT NOT NULL)`,
    );
    // As for the lists of accounts, a follow ends in many ways. When an account
    // moves, its new address does not take its place: this list is public, and
    // the account alone chooses where it moves.
    sql.exec(
      `CREATE TRIGGER IF NOT EXISTS client_featured_unfollow
         AFTER DELETE ON following BEGIN
           DELETE FROM client_featured_account WHERE actor = OLD.actor;
         END`,
    );
  }

  hasAccount(actor: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM client_featured_account
             WHERE actor = ?) AS n`,
          actor,
        )
        .one().n > 0
    );
  }

  /** The caller checks that the account is followed. */
  addAccount(actor: string): void {
    this.#sql.exec(
      `INSERT OR IGNORE INTO client_featured_account (actor) VALUES (?)`,
      actor,
    );
  }

  removeAccount(actor: string): void {
    this.#sql.exec(
      `DELETE FROM client_featured_account WHERE actor = ?`,
      actor,
    );
  }

  /** All featured hashtags, the oldest first. */
  tags(): FeaturedTagRow[] {
    return this.#sql
      .exec<FeaturedTagRow>(`SELECT * FROM client_featured_tag ORDER BY id`)
      .toArray();
  }

  /** The hashtag in any spelling, or `undefined` when it is not featured. */
  tag(name: string): FeaturedTagRow | undefined {
    const key = hashtagKey(name);
    return this.tags().find(({ tag }) => tag === key);
  }

  /** One that is there stays as it is. `null` when there is no place for more. */
  addTag(name: string): FeaturedTagRow | null {
    const known = this.tag(name);
    if (known) return known;
    if (this.tags().length >= MAX_FEATURED_HASHTAGS) return null;
    return this.#sql
      .exec<FeaturedTagRow>(
        `INSERT INTO client_featured_tag (tag, name) VALUES (?, ?) RETURNING *`,
        hashtagKey(name),
        name,
      )
      .one();
  }

  removeTag({ id }: FeaturedTagRow): void {
    this.#sql.exec(`DELETE FROM client_featured_tag WHERE id = ?`, id);
  }
}
