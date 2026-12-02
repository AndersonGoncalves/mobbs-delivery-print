import axios from 'axios';

/**
 * specs/0243 — servidores conhecidos. O mesmo executável serve produção e homologação; a chave de API é aleatória e
 * diferente em cada ambiente, então a própria chave diz qual servidor usar (REQ-2). Produção primeiro: é onde está a
 * imensa maioria das chaves.
 */
export interface KnownEnvironment {
  name: string;
  bffUrl: string;
  /** Pedido do usuário (02/12/2026) — produção grava `.env`; homologação, `.env-hml` (dá pra ver o ambiente pelo nome). */
  envFileName: string;
}

export const KNOWN_ENVIRONMENTS: readonly KnownEnvironment[] = [
  { name: 'produção', bffUrl: 'https://api.bsdelivery.com.br', envFileName: '.env' },
  { name: 'homologação', bffUrl: 'https://api-hml.bsdelivery.com.br', envFileName: '.env-hml' },
];

export type ProbeResult = 'accepted' | 'rejected' | 'unreachable';

export type KeyProbe = (bffUrl: string, apiKey: string) => Promise<ProbeResult>;

/** Uma consulta à fila (a mesma que o ciclo normal faz): 2xx aceita, 401/403 recusa, o resto (rede, 5xx) inacessível. */
export const probeApiKey: KeyProbe = async (bffUrl, apiKey) => {
  try {
    await axios.get(`${bffUrl}/restaurants/me/print-queue/pending`, {
      headers: { 'X-Print-Api-Key': apiKey },
      timeout: 10000,
    });
    return 'accepted';
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    return status === 401 || status === 403 ? 'rejected' : 'unreachable';
  }
};

export type DetectionResult =
  | { kind: 'found'; environment: KnownEnvironment }
  | { kind: 'not-found' }
  | { kind: 'unreachable' };

/**
 * REQ-2 a REQ-4 — primeiro servidor que aceitar a chave. Se nenhum aceitar e pelo menos um respondeu "recusada", a
 * chave está errada (`not-found`); se nenhum respondeu, é conexão (`unreachable`).
 */
export async function detectEnvironment(
  apiKey: string,
  probe: KeyProbe = probeApiKey,
  environments: readonly KnownEnvironment[] = KNOWN_ENVIRONMENTS,
): Promise<DetectionResult> {
  let anyRejected = false;
  for (const environment of environments) {
    const result = await probe(environment.bffUrl, apiKey);
    if (result === 'accepted') return { kind: 'found', environment };
    if (result === 'rejected') anyRejected = true;
  }
  return anyRejected ? { kind: 'not-found' } : { kind: 'unreachable' };
}

/**
 * REQ-5 — mensagem do ciclo de consulta. Chave recusada (401/403) explica o que fazer; o resto mantém o texto de
 * sempre.
 */
export function describePollError(error: unknown, bffUrl: string): string {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  if (status === 401 || status === 403) {
    return `O servidor ${bffUrl} recusou a chave de API. Copie a chave de novo em "Impressão automática" na retaguarda`
      + ' e corrija PRINT_API_KEY no .env (ou apague o .env e abra o programa de novo para configurar).';
  }
  return `Erro inesperado consultando o BFF: ${error instanceof Error ? error.message : String(error)}`;
}
