import type { AssetType } from '../marketData';

/**
 * As 29 ações selecionadas no backtest de 01/01/2025 a 15/10/2026: só ações (sem ETFs),
 * sem as 12 com retorno negativo em 2+ estratégias, e com as 4 estratégias testadas
 * (SPCX e PURR ficaram de fora por não terem 200 dias de histórico).
 * Editável por estratégia em `params.includeSymbols` (lista vazia = todo o universo).
 */
export const SELECTED_STOCKS = [
  'AAOIUSDT', 'AAPLUSDT', 'AMDSTOCKUSDT', 'AMZNUSDT', 'AVGOUSDT', 'AXTIUSDT', 'BEUSDT', 'BMNRUSDT',
  'DELLUSDT', 'GOOGLUSDT', 'HOODUSDT', 'INTCUSDT', 'LITEUSDT', 'MRNAUSDT', 'MRVLUSDT', 'MSFTUSDT',
  'MUUSDT', 'NBISUSDT', 'NVDAUSDT', 'PENGSTOCKUSDT', 'PLTRUSDT', 'POETUSDT', 'RKLBUSDT', 'SAMSUNGUSDT',
  'SKHYNIXUSDT', 'SNDKUSDT', 'TSEMUSDT', 'TSMUSDT', 'WDCUSDT',
];

/**
 * Lista do RSI2 (23/12/2026): as 165 ações/ETFs com lucro e ≥3 trades no backtest de 20/12/2024 a
 * 23/12/2026 (velas diárias do subjacente, custos 0,2%). Teste fora da amostra (lista de 2025 → 2026):
 * 1,54 vs 0,39 USD/trade nas restantes (p = 0,002). Ordenada do maior para o menor lucro.
 */
export const RSI2_STOCKS = [
  'HUTUSDT', 'AAOIUSDT', 'BEUSDT', 'FLNCUSDT', 'WDCUSDT', 'NBISUSDT', 'KORUUSDT', 'MUUUSDT',
  'SAMSUNGUSDT', 'CIFRUSDT', 'RUMUSDT', 'FNUSDT', 'TSEMUSDT', 'NVDLUSDT', 'ASTSUSDT', 'ZCSHUSDT',
  'LITEUSDT', 'COHRUSDT', 'MXLUSDT', 'APLDUSDT', 'TERUSDT', 'GLWUSDT', 'GEVUSDT', 'AEHRUSDT',
  'CIENUSDT', 'EBAYUSDT', 'SOXLUSDT', 'VRTUSDT', 'SNDKUSDT', 'SNOWUSDT', 'LRCXUSDT', 'IONQUSDT',
  'SPXLUSDT', 'SPOTUSDT', 'QBTSUSDT', 'AXTIUSDT', 'SKHYNIXUSDT', 'BNCUSDT', 'HOODUSDT', 'TWSTUSDT',
  'TTWOUSDT', 'PLTRUSDT', 'CYPHUSDT', 'MSTRUSDT', 'MPUSDT', 'CSTOCKUSDT', 'FORMSTOCKUSDT', 'TQQQUSDT',
  'EWYUSDT', 'HIMSUSDT', 'KLACUSDT', 'AMDSTOCKUSDT', 'CRMLUSDT', 'GDXUSDT', 'MUUSDT', 'ONUSDT',
  'SMHUSDT', 'CSCOUSDT', 'MPWRUSDT', 'AMZNUSDT', 'SOXXUSDT', 'CEGUSDT', 'IBKRUSDT', 'VSTUSDT',
  'CATSTOCKUSDT', 'ASMLUSDT', 'RIVNUSDT', 'TTMIUSDT', 'FLEXUSDT', 'AMDLUSDT', 'SOFIUSDT', 'VRTXSTOCKUSDT',
  'BIIBUSDT', 'IWMUSDT', 'EWTUSDT', 'XBIUSDT', 'STMUSDT', 'GSUSDT', 'JNJUSDT', 'ADIUSDT',
  'CRWDUSDT', 'URNMUSDT', 'SMTCUSDT', 'VUSDT', 'KRUSDT', 'ARKKUSDT', 'RBLXUSDT', 'XLIUSDT',
  'ABBVUSDT', 'UMCUSDT', 'EWJUSDT', 'XLEUSDT', 'AMATUSDT', 'NFLXUSDT', 'GEUSDT', 'CGNXUSDT',
  'AMGNUSDT', 'TSMUSDT', 'SPYUSDT', 'AVGOUSDT', 'MRKUSDT', 'UNHUSDT', 'AAPLUSDT', 'ZSUSDT',
  'VKTXUSDT', 'XLUUSDT', 'ILMNUSDT', 'IVVUSDT', 'EWZSUSDT', 'COINUSDT', 'MSFUUSDT', 'QQQUSDT',
  'ANETUSDT', 'ETNUSDT', 'AKAMUSDT', 'GOOGLUSDT', 'TGTSTOCKUSDT', 'SMRUSDT', 'PYPLUSDT', 'NTSKUSDT',
  'XOMUSDT', 'NVDAUSDT', 'XLKUSDT', 'ARTYSTOCKUSDT', 'XLFUSDT', 'FUTUUSDT', 'EWZUSDT', 'RKLBUSDT',
  'TZAUSDT', 'SONYUSDT', 'KOUSDT', 'NIOSTOCKUSDT', 'EQTUSDT', 'BACUSDT', 'DISUSDT', 'CRWVUSDT',
  'IBMUSDT', 'KREUSDT', 'PGUSDT', 'SDGRUSDT', 'AXPUSDT', 'MSFTUSDT', 'MAGSUSDT', 'IRENUSDT',
  'BWETUSDT', 'OKLOUSDT', 'OXYUSDT', 'MRNAUSDT', 'BYDUSDT', 'KSTRUSDT', 'MDTSTOCKUSDT', 'MELIUSDT',
  'NETUSDT', 'SNPSUSDT', 'FISVUSDT', 'NUSTOCKUSDT', 'IBITUSDT', 'XLVUSDT', 'EIDOUSDT', 'BITOUSDT',
  'TMOUSDT', 'WMTUSDT', 'STRCUSDT', 'GRALUSDT', 'LLYUSDT',
];

/** Universo dos backtests: só ações, com mais de 1M USDT de volume em 24h */
export const STOCK_UNIVERSE: { types: AssetType[]; minTurnover24h: number } = {
  types: ['stock'],
  minTurnover24h: 1_000_000,
};

/** Índice da vela de entrada (ou -1 se já não estiver nas velas carregadas) */
export function barIndex(candles: { timestamp: number }[], time: number): number {
  for (let i = candles.length - 1; i >= 0; i--) {
    if (candles[i].timestamp === time) return i;
    if (candles[i].timestamp < time) return -1;
  }
  return -1;
}
