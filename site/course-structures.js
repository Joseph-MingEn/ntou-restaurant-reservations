export class TimeHeap {
  #items = [];

  peek() { return this.#items[0]; }

  push(item) {
    const items = this.#items;
    let index = items.push(item) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (items[parent].at <= item.at) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = item;
  }

  pop() {
    const items = this.#items;
    const first = items[0];
    const last = items.pop();
    if (!items.length) return first;
    let index = 0;
    while (index * 2 + 1 < items.length) {
      const left = index * 2 + 1;
      const right = left + 1;
      const child = right < items.length && items[right].at < items[left].at ? right : left;
      if (items[child].at >= last.at) break;
      items[index] = items[child];
      index = child;
    }
    items[index] = last;
    return first;
  }
}

export class WaitQueue {
  #nodes = new Map();
  #head;
  #tail;

  push(id) {
    if (this.#nodes.has(id)) return;
    const node = { id, previous: this.#tail, next: undefined };
    if (this.#tail) this.#tail.next = node;
    else this.#head = node;
    this.#tail = node;
    this.#nodes.set(id, node);
  }

  peek() { return this.#head?.id; }

  remove(id) {
    const node = this.#nodes.get(id);
    if (!node) return;
    if (node.previous) node.previous.next = node.next;
    else this.#head = node.next;
    if (node.next) node.next.previous = node.previous;
    else this.#tail = node.previous;
    this.#nodes.delete(id);
  }

  position(id) {
    let position = 0;
    for (let node = this.#head; node; node = node.next) {
      if (node.id === id) return position + 1;
      position++;
    }
    return 0;
  }
}
