import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly txCommitHooks = new WeakMap<object, Array<() => void>>();

  /**
   * The connection string is passed in explicitly rather than left to
   * PrismaClient's own .env discovery.
   *
   * That discovery resolves relative to where the client was GENERATED
   * (backend/prisma), not where it runs — so the API could silently connect to a
   * different database from the one its own .env named. Reading it through
   * ConfigService makes the source unambiguous and honours the root .env.
   */
  constructor(config: ConfigService) {
    super({
      datasources: { db: { url: config.getOrThrow<string>('DATABASE_URL') } },
    });

    // Wrap interactive `$transaction` so side-effects registered via `onCommit`
    // (e.g. Socket.IO notifications) fire ONLY after PostgreSQL commits and
    // never leak on rollback or race ahead of the commit.
    const rawTransaction = this.$transaction.bind(this) as (...args: unknown[]) => Promise<unknown>;
    this.$transaction = (async (...args: unknown[]) => {
      if (typeof args[0] === 'function') {
        const fn = args[0] as (tx: Prisma.TransactionClient) => Promise<unknown>;
        const hooks: Array<() => void> = [];
        const result = await rawTransaction(async (tx: Prisma.TransactionClient) => {
          hooks.length = 0;
          this.txCommitHooks.set(tx, hooks);
          return fn(tx);
        }, ...args.slice(1));

        for (const hook of hooks) {
          try {
            hook();
          } catch (err) {
            this.logger.warn(
              `Post-commit hook failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        return result;
      }

      return rawTransaction(...args);
    }) as typeof this.$transaction;
  }

  /**
   * Run `fn` after the interactive transaction `tx` commits.
   * When called outside a transaction (`tx` is undefined), `fn` runs immediately.
   */
  onCommit(tx: Prisma.TransactionClient | undefined, fn: () => void): void {
    if (!tx) {
      fn();
      return;
    }
    const hooks = this.txCommitHooks.get(tx);
    if (hooks) {
      hooks.push(fn);
      return;
    }
    fn();
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
