// LoreHub patch 2 (CSP): a new file, not in upstream ueblueprint.
//
// Sets style properties through the CSSOM only. Lit's styleMap writes a style attribute on its
// first render, which a Content-Security-Policy without 'unsafe-inline' for styles refuses (the
// LoreHub web app's policy); CSSOM writes are allowed. Bind it to an element's style attribute:
// style="${cssProperties({ "--name": value, visibility: "hidden" })}". Names are CSS property
// names as written in CSS; a property left out of a later render keeps its earlier value.
import { noChange } from "lit"
import { Directive, PartType, directive } from "lit/directive.js"

class CssPropertiesDirective extends Directive {

    constructor(partInfo) {
        super(partInfo)
        if (partInfo.type !== PartType.ATTRIBUTE || partInfo.name !== "style" || partInfo.strings?.length > 2) {
            throw new Error("cssProperties must be the whole value of a style attribute")
        }
    }

    render(properties) {
        return noChange
    }

    update(part, [properties]) {
        const style = part.element.style
        for (const [name, value] of Object.entries(properties)) {
            style.setProperty(name, value)
        }
        return noChange
    }
}

export const cssProperties = directive(CssPropertiesDirective)
