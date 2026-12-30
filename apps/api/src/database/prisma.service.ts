import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  // Se cierra al final: Nest llama a este hook cuando el servidor HTTP ya terminó las solicitudes en curso.
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
