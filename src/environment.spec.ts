import axios from 'axios';
import { describePollError, detectEnvironment, probeApiKey } from './environment';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { __esModule: true, default: { ...actual.default, get: jest.fn(), isAxiosError: actual.default.isAxiosError } };
});
const mockedGet = axios.get as jest.Mock;

function httpError(status: number) {
  return new axios.AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, { status } as never);
}

// specs/0243 — descoberta do servidor pela chave.
describe('probeApiKey (specs/0243)', () => {
  beforeEach(() => mockedGet.mockReset());

  it('2xx aceita, consultando a fila com a chave no cabeçalho', async () => {
    mockedGet.mockResolvedValue({ status: 200, data: { orders: [] } });
    await expect(probeApiKey('https://api-hml.bsdelivery.com.br', 'k')).resolves.toBe('accepted');
    expect(mockedGet).toHaveBeenCalledWith(
      'https://api-hml.bsdelivery.com.br/restaurants/me/print-queue/pending',
      expect.objectContaining({ headers: { 'X-Print-Api-Key': 'k' } }),
    );
  });

  it('401/403 recusa; erro de rede ou 5xx é inacessível', async () => {
    mockedGet.mockRejectedValueOnce(httpError(401));
    await expect(probeApiKey('u', 'k')).resolves.toBe('rejected');
    mockedGet.mockRejectedValueOnce(httpError(403));
    await expect(probeApiKey('u', 'k')).resolves.toBe('rejected');
    mockedGet.mockRejectedValueOnce(httpError(502));
    await expect(probeApiKey('u', 'k')).resolves.toBe('unreachable');
    mockedGet.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(probeApiKey('u', 'k')).resolves.toBe('unreachable');
  });
});

describe('detectEnvironment (specs/0243)', () => {
  it('AC-2: chave de produção encontra produção (testada primeiro)', async () => {
    const probe = jest.fn().mockResolvedValue('accepted');
    await expect(detectEnvironment('k', probe)).resolves.toEqual({
      kind: 'found', environment: { name: 'produção', bffUrl: 'https://api.bsdelivery.com.br', envFileName: '.env' },
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('AC-1: recusada em produção e aceita em homologação encontra homologação', async () => {
    const probe = jest.fn().mockResolvedValueOnce('rejected').mockResolvedValueOnce('accepted');
    await expect(detectEnvironment('k', probe)).resolves.toMatchObject({ kind: 'found', environment: { name: 'homologação' } });
  });

  it('AC-3/AC-4: recusada em algum → not-found; nenhum respondeu → unreachable', async () => {
    await expect(detectEnvironment('k', jest.fn().mockResolvedValueOnce('unreachable').mockResolvedValueOnce('rejected'))).resolves.toEqual({ kind: 'not-found' });
    await expect(detectEnvironment('k', jest.fn().mockResolvedValue('unreachable'))).resolves.toEqual({ kind: 'unreachable' });
  });
});

describe('describePollError (specs/0243 REQ-5/AC-5)', () => {
  it('chave recusada explica o que fazer e cita o servidor', () => {
    const message = describePollError(httpError(401), 'https://api.bsdelivery.com.br');
    expect(message).toContain('O servidor https://api.bsdelivery.com.br recusou a chave de API');
    expect(message).toContain('apague o .env');
  });

  it('outros erros mantêm o texto de sempre', () => {
    expect(describePollError(new Error('timeout'), 'u')).toBe('Erro inesperado consultando o BFF: timeout');
  });
});
