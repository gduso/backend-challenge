import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { OpenWallet } from "@/application/wallets/open-wallet";
import { ReconcileWallet } from "@/application/wallets/reconcile-wallet";
import { WageringQueries } from "@/application/queries";
import { ProviderAuthGuard } from "./auth.guard";
import { presentLedgerEntry, presentWallet } from "./presenters";

@Controller("wallets")
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(
    @Inject(OpenWallet) private readonly openWallet: OpenWallet,
    @Inject(ReconcileWallet) private readonly reconcileWallet: ReconcileWallet,
    @Inject(WageringQueries) private readonly queries: WageringQueries,
  ) {}

  @Post()
  @HttpCode(201)
  create(@Body() body: unknown) {
    return this.openWallet.execute(body);
  }

  @Get(":walletId")
  async get(@Param("walletId") walletId: string) {
    return presentWallet(await this.queries.wallet(walletId));
  }

  @Get(":walletId/ledger")
  async ledger(
    @Param("walletId") walletId: string,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
  ) {
    const page = await this.queries.ledger(walletId, cursor, limit);
    return { items: page.items.map(presentLedgerEntry), nextCursor: page.nextCursor };
  }

  @Post(":walletId/reconciliation")
  @HttpCode(200)
  reconcile(@Param("walletId") walletId: string, @Req() req: Request & { correlationId?: string }) {
    return this.reconcileWallet.execute(walletId, req.correlationId);
  }
}
