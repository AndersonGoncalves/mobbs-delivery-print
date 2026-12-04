import { runPollCycle } from './pollCycle';
import type { BffClient } from './bffClient';
import type { Printer } from './printer';

function buildBffClient(overrides: Partial<BffClient> = {}): BffClient {
  return {
    fetchPendingOrders: jest.fn().mockResolvedValue({
      pollIntervalSeconds: 10,
      orders: [
        { orderId: 'o-1', lines: [{ text: 'ID PEDIDO: 1' }] },
        { orderId: 'o-2', lines: [{ text: 'ID PEDIDO: 2' }] },
      ],
    }),
    markPrinted: jest.fn().mockResolvedValue(undefined),
    fetchPendingFiscalReceipts: jest.fn().mockResolvedValue({ orders: [] }),
    markFiscalPrinted: jest.fn().mockResolvedValue(undefined),
    fetchPendingCancelNotices: jest.fn().mockResolvedValue({ orders: [] }),
    markCancelNoticePrinted: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as BffClient;
}

function buildPrinter(overrides: Partial<Printer> = {}): Printer {
  return { print: jest.fn().mockResolvedValue(undefined), ...overrides };
}

describe('runPollCycle (specs/0139-impressao-automatica-bridge REQ-9/REQ-10)', () => {
  it('imprime cada pedido pendente e só confirma depois da impressão ter sucesso', async () => {
    const bffClient = buildBffClient();
    const printer = buildPrinter();

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(printer.print).toHaveBeenCalledTimes(2);
    expect(printer.print).toHaveBeenCalledWith([{ text: 'ID PEDIDO: 1' }]);
    expect(bffClient.markPrinted).toHaveBeenCalledWith('o-1');
    expect(bffClient.markPrinted).toHaveBeenCalledWith('o-2');
    expect(result).toEqual({ pollIntervalSeconds: 10, printedCount: 2, failedCount: 0 });
  });

  it('REQ-10 — pedido que falha ao imprimir não é confirmado, mas não trava os demais do ciclo', async () => {
    const bffClient = buildBffClient();
    const printer = buildPrinter({
      print: jest
        .fn()
        .mockRejectedValueOnce(new Error('impressora desconectada'))
        .mockResolvedValueOnce(undefined),
    });

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(bffClient.markPrinted).toHaveBeenCalledTimes(1);
    expect(bffClient.markPrinted).toHaveBeenCalledWith('o-2');
    expect(bffClient.markPrinted).not.toHaveBeenCalledWith('o-1');
    expect(result).toEqual({ pollIntervalSeconds: 10, printedCount: 1, failedCount: 1 });
  });

  // Pedido explícito do usuário (16/11/2026) — fila separada do cupom fiscal simplificado.
  it('imprime também o cupom fiscal pendente, como um segundo papel, depois do ticket normal', async () => {
    const bffClient = buildBffClient({
      fetchPendingOrders: jest.fn().mockResolvedValue({ pollIntervalSeconds: 10, orders: [] }),
      fetchPendingFiscalReceipts: jest.fn().mockResolvedValue({
        orders: [{ orderId: 'o-3', lines: [{ text: 'NFC-e no 123 Serie 1' }] }],
      }),
    });
    const printer = buildPrinter();

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(printer.print).toHaveBeenCalledWith([{ text: 'NFC-e no 123 Serie 1' }]);
    expect(bffClient.markFiscalPrinted).toHaveBeenCalledWith('o-3');
    expect(result).toEqual({ pollIntervalSeconds: 10, printedCount: 1, failedCount: 0 });
  });

  it('falha ao imprimir o cupom fiscal não trava o ciclo nem confirma a impressão', async () => {
    const bffClient = buildBffClient({
      fetchPendingOrders: jest.fn().mockResolvedValue({ pollIntervalSeconds: 10, orders: [] }),
      fetchPendingFiscalReceipts: jest.fn().mockResolvedValue({
        orders: [{ orderId: 'o-3', lines: [{ text: 'NFC-e no 123 Serie 1' }] }],
      }),
    });
    const printer = buildPrinter({ print: jest.fn().mockRejectedValue(new Error('impressora desconectada')) });

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(bffClient.markFiscalPrinted).not.toHaveBeenCalled();
    expect(result).toEqual({ pollIntervalSeconds: 10, printedCount: 0, failedCount: 1 });
  });

  it('sem pedidos pendentes, não chama a impressora', async () => {
    const bffClient = buildBffClient({
      fetchPendingOrders: jest.fn().mockResolvedValue({ pollIntervalSeconds: 15, orders: [] }),
    });
    const printer = buildPrinter();

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(printer.print).not.toHaveBeenCalled();
    expect(result).toEqual({ pollIntervalSeconds: 15, printedCount: 0, failedCount: 0 });
  });
});

describe('runPollCycle — specs/0249 S68 (aviso de cancelamento)', () => {
  const noOrders = { fetchPendingOrders: jest.fn().mockResolvedValue({ pollIntervalSeconds: 10, orders: [] }) };

  it('imprime o aviso de cancelamento e só confirma depois de imprimir', async () => {
    const bffClient = buildBffClient({
      ...noOrders,
      fetchPendingCancelNotices: jest.fn().mockResolvedValue({ orders: [{ orderId: 'o-51', lines: [{ text: 'PEDIDO #51 CANCELADO' }] }] }),
    });
    const printer = buildPrinter();

    const result = await runPollCycle(bffClient, printer, () => undefined);

    expect(printer.print).toHaveBeenCalledWith([{ text: 'PEDIDO #51 CANCELADO' }]);
    expect(bffClient.markCancelNoticePrinted).toHaveBeenCalledWith('o-51');
    expect(result.printedCount).toBe(1);
  });

  it('aviso que falha ao imprimir não é confirmado (tenta de novo no próximo ciclo)', async () => {
    const bffClient = buildBffClient({
      ...noOrders,
      fetchPendingCancelNotices: jest.fn().mockResolvedValue({ orders: [{ orderId: 'o-51', lines: [{ text: 'x' }] }] }),
    });
    const result = await runPollCycle(bffClient, buildPrinter({ print: jest.fn().mockRejectedValue(new Error('sem papel')) }), () => undefined);

    expect(bffClient.markCancelNoticePrinted).not.toHaveBeenCalled();
    expect(result.failedCount).toBe(1);
  });

  it('servidor sem a fila de avisos (ex.: 404) não derruba o ciclo das comandas', async () => {
    const logs: string[] = [];
    const bffClient = buildBffClient({ fetchPendingCancelNotices: jest.fn().mockRejectedValue(new Error('Request failed with status code 404')) });

    const result = await runPollCycle(bffClient, buildPrinter(), (message) => logs.push(message));

    expect(result).toEqual({ pollIntervalSeconds: 10, printedCount: 2, failedCount: 0 });
    expect(logs.some((message) => message.includes('avisos de cancelamento'))).toBe(true);
  });
});

