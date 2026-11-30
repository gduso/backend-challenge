import {
  type DynamicModule,
  Inject,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { MikroORM } from "@mikro-orm/postgresql";
import type { AppConfig } from "./config";
import { systemClock, type Clock, type UnitOfWork } from "./application/ports";
import { noopLogger, noopMetrics, type Logger, type Metrics } from "./application/observability";
import { WageringQueries, type WageringReadModel } from "./application/queries";
import { WagerApplier } from "./application/wagering/wager-applier";
import { SubmitWagerTransaction } from "./application/wagering/submit-wager-transaction";
import { OpenWallet } from "./application/wallets/open-wallet";
import { ReconcileWallet } from "./application/wallets/reconcile-wallet";
import { createOrmConfig } from "./infrastructure/persistence/mikro-orm.config";
import { MikroOrmUnitOfWork } from "./infrastructure/persistence/mikro-orm-unit-of-work";
import { MikroOrmReadModel } from "./infrastructure/persistence/mikro-orm-read-model";
import { CLOCK, CONFIG, LOGGER, METRICS, ORM, READ_MODEL, SQS_CLIENT, UNIT_OF_WORK } from "./infrastructure/tokens";
import type { SQSClient } from "@aws-sdk/client-sqs";
import { PublishOutbox } from "./application/messaging/publish-outbox";
import { ConsumeWagerMessage } from "./application/messaging/consume-wager-message";
import { ProcessPendingReferences } from "./application/wagering/process-pending-references";
import { createSqsClient, QueueUrls } from "./infrastructure/messaging/sqs";
import { SqsEventPublisher } from "./infrastructure/messaging/sqs-event-publisher";
import { SqsWagerConsumer } from "./infrastructure/messaging/sqs-wager-consumer";
import { WorkersService } from "./infrastructure/workers/workers.service";
import { HealthController } from "./infrastructure/http/health.controller";
import { MetricsController } from "./infrastructure/http/metrics.controller";
import { ErrorFilter } from "./infrastructure/http/error.filter";
import { CorrelationMiddleware } from "./infrastructure/http/correlation.middleware";
import { ProviderAuthGuard } from "./infrastructure/http/auth.guard";
import { WageringController } from "./infrastructure/http/wagering.controller";
import { WalletsController } from "./infrastructure/http/wallets.controller";

export interface AppModuleOptions {
  config: AppConfig;
  logger?: Logger;
  metrics?: Metrics;
  clock?: Clock;
}

class OrmLifecycle implements OnApplicationShutdown {
  constructor(@Inject(ORM) private readonly orm: MikroORM) {}

  async onApplicationShutdown(): Promise<void> {
    await this.orm.close(true);
  }
}

/**
 * Composition root: the only place that knows which adapter implements which
 * port. Use cases are plain classes wired with factories, so the application
 * layer has no NestJS decorators.
 */
@Module({})
export class AppModule implements NestModule {
  static forRoot(options: AppModuleOptions): DynamicModule {
    const { config } = options;

    return {
      module: AppModule,
      controllers: [HealthController, MetricsController, WalletsController, WageringController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: LOGGER, useValue: options.logger ?? noopLogger },
        { provide: METRICS, useValue: options.metrics ?? noopMetrics },
        { provide: CLOCK, useValue: options.clock ?? systemClock },
        {
          provide: ORM,
          useFactory: () =>
            MikroORM.init(createOrmConfig({ clientUrl: config.databaseUrl, poolMax: config.databasePoolMax })),
        },
        OrmLifecycle,
        { provide: UNIT_OF_WORK, inject: [ORM], useFactory: (orm: MikroORM) => new MikroOrmUnitOfWork(orm) },
        { provide: READ_MODEL, inject: [ORM], useFactory: (orm: MikroORM) => new MikroOrmReadModel(orm) },
        { provide: WagerApplier, useFactory: () => new WagerApplier(config.referenceRetry) },
        {
          provide: SubmitWagerTransaction,
          inject: [UNIT_OF_WORK, WagerApplier, CLOCK, METRICS],
          useFactory: (uow: UnitOfWork, applier: WagerApplier, clock: Clock, metrics: Metrics) =>
            new SubmitWagerTransaction(uow, applier, clock, metrics),
        },
        {
          provide: OpenWallet,
          inject: [UNIT_OF_WORK, CLOCK],
          useFactory: (uow: UnitOfWork, clock: Clock) => new OpenWallet(uow, clock),
        },
        {
          provide: WageringQueries,
          inject: [READ_MODEL],
          useFactory: (read: WageringReadModel) => new WageringQueries(read),
        },
        {
          provide: ReconcileWallet,
          inject: [READ_MODEL, LOGGER, METRICS],
          useFactory: (read: WageringReadModel, logger: Logger, metrics: Metrics) =>
            new ReconcileWallet(read, logger, metrics),
        },
        // --- messaging & workers
        { provide: SQS_CLIENT, useFactory: () => createSqsClient(config.sqs) },
        { provide: QueueUrls, inject: [SQS_CLIENT], useFactory: (client: SQSClient) => new QueueUrls(client) },
        {
          provide: PublishOutbox,
          inject: [UNIT_OF_WORK, SQS_CLIENT, QueueUrls, CLOCK, LOGGER, METRICS],
          useFactory: (uow: UnitOfWork, client: SQSClient, urls: QueueUrls, clock: Clock, logger: Logger, metrics: Metrics) =>
            new PublishOutbox(uow, new SqsEventPublisher(client, urls, config.sqs.eventsQueueName), clock, logger, metrics, {
              batchSize: config.outbox.batchSize,
              backoff: config.outbox.backoff,
            }),
        },
        {
          provide: ProcessPendingReferences,
          inject: [UNIT_OF_WORK, WagerApplier, CLOCK, LOGGER, METRICS],
          useFactory: (uow: UnitOfWork, applier: WagerApplier, clock: Clock, logger: Logger, metrics: Metrics) =>
            new ProcessPendingReferences(uow, applier, clock, logger, metrics, config.referenceWorker.batchSize),
        },
        {
          provide: ConsumeWagerMessage,
          inject: [SubmitWagerTransaction, LOGGER, METRICS],
          useFactory: (submit: SubmitWagerTransaction, logger: Logger, metrics: Metrics) =>
            new ConsumeWagerMessage(submit, config.sqs.consumerName, logger, metrics),
        },
        {
          provide: SqsWagerConsumer,
          inject: [SQS_CLIENT, QueueUrls, ConsumeWagerMessage, LOGGER, METRICS],
          useFactory: (client: SQSClient, urls: QueueUrls, handler: ConsumeWagerMessage, logger: Logger, metrics: Metrics) =>
            new SqsWagerConsumer(client, urls, handler, config.sqs, logger, metrics),
        },
        WorkersService,

        ProviderAuthGuard,
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
      exports: [ORM, UNIT_OF_WORK, READ_MODEL, WagerApplier, SubmitWagerTransaction, LOGGER, METRICS, CLOCK, CONFIG],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes("*path");
  }
}
