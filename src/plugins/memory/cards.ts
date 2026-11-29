/**
 * 记忆卡册：学习/归档的奖励掉落。
 *
 * - 面向 UI 的是「卡面 + 卡背」的组合，卡面来自 resource/card/1_Text..12_Text，
 *   卡背只有一张素材，用 back 变体（赤星/金徽/墨夜）做组合。
 * - 掉落是概率事件，但记录一旦写入就不可变；卡册和归档标记都在
 *   .harness/memory/cards.json，随工作区走。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface CardFace {
  id: string;
  title: string;
  file: string;
  quote: string;
}

export interface CardBack {
  id: string;
  title: string;
  tone: string;
}

export interface CollectedCard {
  cardId: string;
  faceId: string;
  backId: string;
  title: string;
  quote: string;
  obtainedAt: string;
  source: 'learn' | 'archive' | 'easter' | string;
}

export interface CardsFile {
  version: 1;
  cards: CollectedCard[];
  archived: string[];
}

export const CARD_FACES: CardFace[] = [
  { id: '1', title: '星火', file: '1_Text.png', quote: '先把第一件事做成。星火不嫌小，怕的是不肯点。' },
  { id: '2', title: '跋涉', file: '2_Text.png', quote: '慢一点没关系，方向对就行。你今天比昨天多走了一步。' },
  { id: '3', title: '赤水', file: '3_Text.png', quote: '路走不通就换一条。会转弯，不是退缩。' },
  { id: '4', title: '雪山', file: '4_Text.png', quote: '冷的时候更要记住为什么出发。翻过去，风会小一点。' },
  { id: '5', title: '草地', file: '5_Text.png', quote: '看不见路的时候，先照顾好脚下这一步。' },
  { id: '6', title: '腊子口', file: '6_Text.png', quote: '最难的那道口子，往往就是转折点。再试一次。' },
  { id: '7', title: '六盘', file: '7_Text.png', quote: '站高一点再回看，很多坎其实已经过去了。' },
  { id: '8', title: '吴起', file: '8_Text.png', quote: '到达不是结束，是把一路学到的本事收进背包。' },
  { id: '9', title: '延河', file: '9_Text.png', quote: '把经验讲清楚，下一次就不用从零开始。' },
  { id: '10', title: '宝塔', file: '10_Text.png', quote: '真正靠得住的，是反复验证过的那点确定性。' },
  { id: '11', title: '会师', file: '11_Text.png', quote: '一个人走得快，一群人走得远。把方法留给后来的人。' },
  { id: '12', title: '新程', file: '12_Text.png', quote: '这张卡收下，下一页空白也归你。继续走。' },
];

export const CARD_BACKS: CardBack[] = [
  { id: 'red', title: '赤星', tone: 'red' },
  { id: 'gold', title: '金徽', tone: 'gold' },
  { id: 'ink', title: '墨夜', tone: 'ink' },
];

export interface CardStoreOptions {
  root: string;
  random?: () => number;
  now?: () => Date;
}

function emptyFile(): CardsFile {
  return { version: 1, cards: [], archived: [] };
}

export class CardStore {
  private readonly file: string;
  private readonly random: () => number;
  private readonly now: () => Date;
  private data: CardsFile;

  constructor(options: CardStoreOptions) {
    this.file = join(options.root, 'cards.json');
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => new Date());
    this.data = this.read();
  }

  private read(): CardsFile {
    if (!existsSync(this.file)) return emptyFile();
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<CardsFile>;
      return {
        version: 1,
        cards: Array.isArray(parsed.cards) ? parsed.cards.filter((card): card is CollectedCard => Boolean(card && typeof card.cardId === 'string')) : [],
        archived: Array.isArray(parsed.archived) ? parsed.archived.filter((id): id is string => typeof id === 'string') : [],
      };
    } catch {
      return emptyFile();
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    renameSync(temp, this.file);
  }

  list(): CollectedCard[] {
    return [...this.data.cards].sort((a, b) => (a.obtainedAt < b.obtainedAt ? 1 : -1));
  }

  catalog(): { faces: CardFace[]; backs: CardBack[] } {
    return { faces: CARD_FACES, backs: CARD_BACKS };
  }

  archived(): string[] {
    return [...this.data.archived];
  }

  isArchived(episodeId: string): boolean {
    return this.data.archived.includes(episodeId);
  }

  archive(episodeId: string): boolean {
    if (!episodeId || this.isArchived(episodeId)) return false;
    this.data.archived.push(episodeId);
    this.persist();
    return true;
  }

  /** 概率掉落；force 只给彩蛋/调试用 */
  draw(source: string, chance = 0.35, force = false): CollectedCard | null {
    if (!force && this.random() >= chance) return null;
    const face = CARD_FACES[Math.floor(this.random() * CARD_FACES.length)] ?? CARD_FACES[0];
    const back = CARD_BACKS[Math.floor(this.random() * CARD_BACKS.length)] ?? CARD_BACKS[0];
    const at = this.now();
    const card: CollectedCard = {
      cardId: `card_${at.getTime().toString(36)}_${this.random().toString(36).slice(2, 8)}`,
      faceId: face.id,
      backId: back.id,
      title: face.title,
      quote: face.quote,
      obtainedAt: at.toISOString(),
      source,
    };
    this.data.cards.push(card);
    this.persist();
    return card;
  }
}
