import type { IDatabase } from './IDatabase';
import type { SortDirection } from './query';

/** Operators allowed on a field of type V. */
export type FieldOps<V> = {
  $eq?: V | null;
  $ne?: V | null;
  $in?: V[];
  $nin?: V[];
  $exists?: boolean;
} & (NonNullable<V> extends number | string | Date ? { $gt?: V; $gte?: V; $lt?: V; $lte?: V } : {})
  & (NonNullable<V> extends string ? { $like?: string } : {});

/** A where object checked against the row type T. */
export type WhereOf<T> = { [K in keyof T]?: T[K] | null | FieldOps<T[K]> } & {
  $or?: WhereOf<T>[];
  $and?: WhereOf<T>[];
};

type Key<T> = keyof T & string;

export interface TypedSelectOptions<T> {
  orderBy?: { [K in Key<T>]?: SortDirection } | Key<T>;
  limit?: number;
  offset?: number;
  fields?: Key<T>[];
}

/** Fields whose type is numeric (for increment/decrement). */
export type NumericKeys<T> = { [K in Key<T>]-?: NonNullable<T[K]> extends number ? K : never }[Key<T>];

/** Increment / decrement payload: numeric fields only; `never` when the row has none, so nothing is accepted. */
export type NumericPatch<T> = [NumericKeys<T>] extends [never] ? never : { [K in NumericKeys<T>]?: number };

/** Insert payload: `_id` becomes optional (the adapter generates it). */
export type InsertOf<T> = Omit<T, '_id'> & Partial<Pick<T, Extract<keyof T, '_id'>>>;

type IdOf<T> = T extends { _id: infer I } ? I : any;

/**
 * A table bound to a row type: `db.table<User>('users')`.
 * Purely a typing layer; every call goes straight to the database instance.
 */
export class Table<T extends object> {
  constructor(private readonly db: IDatabase, readonly name: string) {}

  select<K extends Key<T>>(where: WhereOf<T> | null | undefined, options: TypedSelectOptions<T> & { fields: K[] }): Promise<Pick<T, K>[]>;
  select(where?: WhereOf<T> | null, options?: TypedSelectOptions<T> & { fields?: undefined }): Promise<T[]>;
  /** Options that may or may not project: any field can be absent. */
  select(where: WhereOf<T> | null | undefined, options: TypedSelectOptions<T>): Promise<Partial<T>[]>;
  select(where?: WhereOf<T> | null, options?: TypedSelectOptions<T>): Promise<any[]> {
    return this.db.select(this.name, where as any, options as any);
  }

  selectOne<K extends Key<T>>(where: WhereOf<T> | null | undefined, options: TypedSelectOptions<T> & { fields: K[] }): Promise<Pick<T, K> | null>;
  selectOne(where?: WhereOf<T> | null, options?: TypedSelectOptions<T> & { fields?: undefined }): Promise<T | null>;
  selectOne(where: WhereOf<T> | null | undefined, options: TypedSelectOptions<T>): Promise<Partial<T> | null>;
  selectOne(where?: WhereOf<T> | null, options?: TypedSelectOptions<T>): Promise<any> {
    return this.db.selectOne(this.name, where as any, options as any);
  }

  insert(data: InsertOf<T>): Promise<IdOf<T>> {
    return this.db.insert(this.name, data as any);
  }

  bulkInsert(rows: InsertOf<T>[]): Promise<number> {
    return this.db.bulkInsert(this.name, rows as any[]);
  }

  update(data: Partial<Omit<T, '_id'>>, where: WhereOf<T>): Promise<number> {
    return this.db.update(this.name, data as any, where as any);
  }

  set(data: Partial<Omit<T, '_id'>>, where: WhereOf<T>): Promise<any> {
    return this.db.set(this.name, data as any, where as any);
  }

  delete(where: WhereOf<T>): Promise<number> {
    return this.db.delete(this.name, where as any);
  }

  increment(fields: NumericPatch<T>, where: WhereOf<T>): Promise<number> {
    return this.db.increment(this.name, fields as any, where as any);
  }

  decrement(fields: NumericPatch<T>, where: WhereOf<T>): Promise<number> {
    return this.db.decrement(this.name, fields as any, where as any);
  }

  count(where?: WhereOf<T> | null): Promise<number> {
    return this.db.count(this.name, where as any);
  }

  exists(where?: WhereOf<T> | null): Promise<boolean> {
    return this.db.exists(this.name, where as any);
  }
}
