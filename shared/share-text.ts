export interface ShareTextBlock {
  title?: string;
  text: string;
}

export const shareTextLimits = { blocks: 8, title: 150, text: 4000 };
