import { Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { newId } from "@/domain/shared/id";

const HEADER = "x-correlation-id";
const VALID = /^[A-Za-z0-9._:\-]{1,100}$/;

/** Propagates X-Correlation-Id (or creates one) and echoes it on the response. */
@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request & { correlationId?: string }, res: Response, next: NextFunction): void {
    const incoming = req.header(HEADER);
    const correlationId = incoming && VALID.test(incoming) ? incoming : newId();
    req.correlationId = correlationId;
    res.setHeader(HEADER, correlationId);
    next();
  }
}
