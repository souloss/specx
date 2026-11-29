import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import DbmlCodeEditor from "./DbmlCodeEditor.vue";

const SAMPLE = `Table users {
  id integer [pk] // primary
}`;

describe("DbmlCodeEditor", () => {
  it("renders CodeMirror with DBML highlighting and mirrors edits", async () => {
    const wrapper = mount(DbmlCodeEditor, { props: { modelValue: SAMPLE, label: "DBML" } });

    const content = wrapper.element.querySelector(".cm-content");
    expect(content?.textContent).toContain("Table users");
    // The tokenizer styles keywords inside the rendered view.
    expect(wrapper.element.querySelector(".dbml-code-keyword")).toBeTruthy();
    expect(wrapper.element.querySelector(".dbml-code-comment")).toBeTruthy();

    await wrapper.setProps({ modelValue: `${SAMPLE}\n` });
    expect(wrapper.element.querySelector(".cm-content")?.textContent).toContain("primary");

    wrapper.unmount();
  });
});
