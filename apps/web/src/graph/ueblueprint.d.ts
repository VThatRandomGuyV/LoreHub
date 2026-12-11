// The part of the vendored ueblueprint (apps/web/vendor/ueblueprint, MIT; vite.config.ts maps the
// "ueblueprint" import to its js/export.js) that the graph renderer uses. Types only.
declare module "ueblueprint" {
  interface Entity { toString(): string }
  export class PinElement extends HTMLElement {
    nodeElement: NodeElement;
    entity: { PinId: Entity; PinName: Entity };
  }
  export class NodeElement extends HTMLElement {
    entity: { getObjectName(): string };
    nodeDisplayName: string;
    readonly updateComplete: Promise<boolean>;
  }
  export class LinkElement extends HTMLElement {
    readonly origin: PinElement | undefined;
    readonly target: PinElement | undefined;
    readonly updateComplete: Promise<boolean>;
  }
  export class Blueprint extends HTMLElement {
    constructor();
    readonly updateComplete: Promise<boolean>;
    mousePosition: [number, number];
    template: {
      viewportElement: HTMLElement;
      viewportSize: [number, number];
      getPasteInputObject(): { pasted(text: string): NodeElement[] };
    };
    getNodes(): NodeElement[];
    getLinks(): LinkElement[];
    unselectAll(): void;
    scrollDelta(x: number, y: number, smooth?: boolean): void;
  }
}
