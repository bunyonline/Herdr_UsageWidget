// Claude Code usage for Herdr: a strip of bars for the sidebar, shown by a layout
// block with props { view: "strip" }. Whichever copies are open, one of them
// collects (data.js); all of them draw.
import { View } from "gpui-kit";
import { Collector } from "./data.js";
import { strip } from "./view.js";

export default class ClaudeUsage extends View {
  init(_props, cx) {
    this.collector = new Collector();
    this.collector.start(cx);
  }

  render() {
    return strip();
  }

  async close() {
    await this.collector.release();
  }
}
