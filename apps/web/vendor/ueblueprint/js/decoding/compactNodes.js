// LoreHub patch 5 (compact nodes): a new file, not in upstream ueblueprint.
import Configuration from "../Configuration.js"

const p = Configuration.paths

/** Nodes Unreal draws without a header (UK2Node::ShouldDrawCompact) and upstream draws with one, by class. */
const byClass = {
    "/Script/BlueprintGraph.K2Node_EnumEquality": "==",
    "/Script/BlueprintGraph.K2Node_EnumInequality": "!=",
    "/Script/BlueprintGraph.K2Node_GetArrayItem": "GET",
}

/** The same for calls of these functions: their CompactNodeTitle in Unreal. */
const byFunction = {
    [p.kismetArrayLibrary]: {
        "Array_Add": "ADD",
        "Array_AddUnique": "ADDUNIQUE",
        "Array_Append": "APPEND",
        "Array_Clear": "CLEAR",
        "Array_Contains": "CONTAINS",
        "Array_Find": "FIND",
        "Array_Get": "GET",
        "Array_Identical": "==",
        "Array_Insert": "INSERT",
        "Array_IsEmpty": "IS EMPTY",
        "Array_IsNotEmpty": "IS NOT EMPTY",
        "Array_IsValidIndex": "IS VALID INDEX",
        "Array_LastIndex": "LAST INDEX",
        "Array_Length": "LENGTH",
        "Array_Random": "RANDOM",
        "Array_Remove": "REMOVE INDEX",
        "Array_RemoveItem": "REMOVE",
        "Array_Resize": "RESIZE",
        "Array_Reverse": "REVERSE",
        "Array_Shuffle": "SHUFFLE",
        "Array_ShuffleFromStream": "SHUFFLE",
        "Array_Swap": "SWAP",
    },
    [p.kismetStringLibrary]: {
        "EqualEqual_StriStri": "==",
        "EqualEqual_StrStr": "===",
        "Len": "LEN",
        "NotEqual_StriStri": "!=",
        "NotEqual_StrStr": "!==",
    },
    "/Script/Engine.KismetTextLibrary": {
        "EqualEqual_IgnoreCase_TextText": "==",
        "EqualEqual_TextText": "===",
        "NotEqual_IgnoreCase_TextText": "!=",
        "NotEqual_TextText": "!==",
    },
}

/** Operators of the math library, called as plain functions; upstream has their titles. */
const mathOperator = /^(?:EqualEqual|NotEqual|Less|LessEqual|Greater|GreaterEqual|Subtract|Multiply|Divide)_/

/** An entry of the tables above. Names come from the asset: "constructor" must not find a built-in. */
const entry = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined

/**
 * The title of a node this patch draws compact, if it has its own
 * @param {ObjectEntity} entity
 */
export function compactTitle(entity) {
    const reference = entity.FunctionReference
    return entry(byClass, entity.getClass())
        ?? entry(entry(byFunction, reference?.MemberParent?.path), reference?.MemberName?.toString())
}

/** @param {ObjectEntity} entity */
export function isCompact(entity) {
    const reference = entity.FunctionReference
    return compactTitle(entity) !== undefined
        || reference?.MemberParent?.path === p.kismetMathLibrary && mathOperator.test(reference.MemberName?.toString() ?? "")
}
