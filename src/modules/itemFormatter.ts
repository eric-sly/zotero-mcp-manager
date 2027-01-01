declare let ztoolkit: ZToolkit;

function logFormatterFailure(
  redactNativeErrors: boolean,
  label: string,
  error: unknown,
  redactedLabel = label,
) {
  if (redactNativeErrors) {
    ztoolkit.log(
      "[ItemFormatter] " + redactedLabel + " (native detail read failed)",
      "error",
    );
    return;
  }
  ztoolkit.log("[ItemFormatter] " + label + ": " + error, "error");
}

// itemType is a Zotero object property. getField("itemType") can return "".
function resolveItemType(item: Zotero.Item): {
  itemType: string;
  itemTypeReason?: string;
} {
  let reason = "missing_item_type";
  try {
    const id = item.itemTypeID;
    if (Number.isInteger(id) && id > 0) {
      const name = Zotero.ItemTypes.getName(id);
      if (name) return { itemType: name };
      reason = "unrecognized_item_type_id";
    }
  } catch {
    reason = "item_type_lookup_failed";
  }

  try {
    const name = item.itemType;
    if (typeof name === "string" && name.trim()) return { itemType: name };
  } catch {
    reason = "item_type_lookup_failed";
  }
  return { itemType: "unknown", itemTypeReason: reason };
}

/**
 * Formats a single Zotero item into a brief JSON object for search results.
 * @param item The Zotero.Item object to format.
 * @returns A JSON object with essential item details.
 */
export function formatItemBrief(item: Zotero.Item): Record<string, any> {
  return {
    key: item.key,
    ...resolveItemType(item),
    title: item.getField("title") || "No Title",
    creators: item
      .getCreators()
      .map((c) => `${c.firstName || ""} ${c.lastName || ""}`.trim())
      .join(", "),
    date: item.getField("date")?.match(/\d{4}/)?.[0] || "", // Extract year
  };
}

/**
 * Formats a single Zotero item into a detailed JSON object.
 * @param item The Zotero.Item object to format.
 * @param fields Optional array of fields to include in the output.
 * @returns A JSON object representing the item.
 */
export async function formatItem(
  item: Zotero.Item,
  fields?: string[],
  options?: { redactNativeErrors?: boolean },
): Promise<Record<string, any>> {
  const redactNativeErrors = options?.redactNativeErrors === true;
  let fieldsToExport: string[];

  if (fields) {
    fieldsToExport = fields;
  } else {
    fieldsToExport = [
      "title",
      "creators",
      "date",
      "itemType",
      "publicationTitle",
      "volume",
      "issue",
      "pages",
      "DOI",
      "url",
      "abstractNote",
      "tags",
      "notes",
      "attachments",
    ];
  }
  const formattedItem: Record<string, any> = {
    key: item.key,
    ...resolveItemType(item),
    zoteroUrl: `zotero://select/library/items/${item.key}`,
  };

  // 安全的字符串获取函数 - 与其他模块保持一致
  function safeGetString(value: any): string {
    if (value === null || value === undefined || value === false) return '';
    return String(value);
  }

  for (const field of fieldsToExport) {
    try {
      switch (field) {
        case "itemType":
        case "itemTypeReason":
          // Already resolved above, including for custom field selections.
          break;
        case "attachments":
          try {
            const attachmentIds = item.getAttachments(false);
            const attachments = Zotero.Items.get(attachmentIds);
            const processedAttachments = [];
            
            for (const attachment of attachments) {
              try {
                if (!attachment || !attachment.isAttachment()) {
                  continue;
                }
                
                // 安全地获取各个字段
                const attachmentData: any = {
                  key: attachment.key || '',
                  linkMode: attachment.attachmentLinkMode || 0,
                  hasFulltext: false,
                  size: 0
                };
                
                // 安全地处理每个字段
                try {
                  attachmentData.title = safeGetString(attachment.getField("title"));
                } catch (e) {
                  attachmentData.title = "";
                  logFormatterFailure(redactNativeErrors, "Error getting attachment title", e);
                }
                
                try {
                  attachmentData.path = safeGetString(attachment.getFilePath());
                } catch (e) {
                  attachmentData.path = "";
                  logFormatterFailure(redactNativeErrors, "Error getting attachment path", e);
                }
                
                try {
                  attachmentData.contentType = safeGetString(attachment.attachmentContentType);
                } catch (e) {
                  attachmentData.contentType = "";
                  logFormatterFailure(redactNativeErrors, "Error getting attachment contentType", e);
                }
                
                try {
                  attachmentData.filename = safeGetString(attachment.attachmentFilename);
                } catch (e) {
                  attachmentData.filename = "";
                  logFormatterFailure(redactNativeErrors, "Error getting attachment filename", e);
                }
                
                try {
                  attachmentData.url = safeGetString(attachment.getField("url"));
                } catch (e) {
                  attachmentData.url = "";
                  logFormatterFailure(redactNativeErrors, "Error getting attachment url", e);
                }
                
                try {
                  attachmentData.hasFulltext = hasExtractableText(attachment, redactNativeErrors);
                } catch (e) {
                  logFormatterFailure(redactNativeErrors, "Error checking extractable text", e);
                }
                
                try {
                  attachmentData.size = await getAttachmentSize(attachment, redactNativeErrors);
                } catch (e) {
                  logFormatterFailure(redactNativeErrors, "Error getting attachment size", e);
                }
                
                // 只添加有效的附件
                if (attachmentData.key) {
                  processedAttachments.push(attachmentData);
                }
                
              } catch (e) {
                logFormatterFailure(redactNativeErrors, "Error processing attachment", e);
                // 继续处理下一个附件，不要因为一个附件的错误影响整个流程
                continue;
              }
            }
            
            formattedItem[field] = processedAttachments;
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting attachments", e);
            formattedItem[field] = [];
          }
          break;
        case "creators":
          try {
            formattedItem[field] = item.getCreators().map((creator) => ({
              firstName: safeGetString(creator.firstName),
              lastName: safeGetString(creator.lastName),
              creatorType: safeGetString(
                Zotero.CreatorTypes.getName(creator.creatorTypeID)
              ) || "unknown",
            }));
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting creators", e);
            formattedItem[field] = [];
          }
          break;
        case "tags":
          try {
            formattedItem[field] = item
              .getTags()
              .map((tag) => safeGetString(tag.tag));
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting tags", e);
            formattedItem[field] = [];
          }
          break;
        case "notes":
          try {
            formattedItem[field] = item
              .getNotes(false)
              .map((noteId: number) => {
                try {
                  const note = Zotero.Items.get(noteId);
                  return note ? safeGetString(note.getNote()) : "";
                } catch (e) {
                  logFormatterFailure(
                    redactNativeErrors,
                    "Error getting note " + noteId,
                    e,
                    "Error getting note",
                  );
                  return "";
                }
              })
              .filter((note) => note);
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting notes", e);
            formattedItem[field] = [];
          }
          break;
        case "collections":
          try {
            formattedItem[field] =
              typeof item.getCollections === "function"
                ? item.getCollections()
                : [];
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting collections", e);
            formattedItem[field] = [];
          }
          break;
        case "date":
          try {
            formattedItem[field] = safeGetString(item.getField("date"));
          } catch (e) {
            logFormatterFailure(redactNativeErrors, "Error getting date", e);
            formattedItem[field] = "";
          }
          break;
        default:
          try {
            const value = item.getField(field);
            formattedItem[field] = safeGetString(value);
          } catch (e) {
            // Field doesn't exist or can't be accessed, skip silently
            formattedItem[field] = "";
          }
          break;
      }
    } catch (e) {
      logFormatterFailure(redactNativeErrors, "Error processing field " + field, e);
      formattedItem[field] = null;
    }
  }

  return formattedItem;
}

/**
 * Check if an attachment has extractable text content
 */
function hasExtractableText(attachment: Zotero.Item, redactNativeErrors = false): boolean {
  try {
    if (!attachment.isAttachment()) return false;
    
    const contentType = attachment.attachmentContentType || "";
    const path = attachment.getFilePath() || "";
    
    // Check for PDF files
    if (contentType.includes("pdf") || path.toLowerCase().endsWith(".pdf")) {
      return true;
    }
    
    // Check for text files
    if (contentType.includes("text") || 
        [".txt", ".md", ".html", ".htm", ".xml"].some(ext => path.toLowerCase().endsWith(ext))) {
      return true;
    }
    
    return false;
  } catch (error) {
    logFormatterFailure(redactNativeErrors, "Error checking extractable text", error);
    return false;
  }
}

/**
 * Get attachment file size
 */
async function getAttachmentSize(attachment: Zotero.Item, redactNativeErrors = false): Promise<number> {
  try {
    if (!attachment.isAttachment()) return 0;
    
    const path = attachment.getFilePath();
    if (!path) return 0;
    
    // Prefer IOUtils.stat (Zotero 7+/10), then legacy OS.File.stat, then nsIFile
    if (typeof IOUtils !== "undefined" && IOUtils.stat) {
      try {
        const stat = await IOUtils.stat(path);
        return (stat as any).size || 0;
      } catch (e) {
        logFormatterFailure(redactNativeErrors, "IOUtils.stat failed", e);
      }
    }

    if (typeof OS !== "undefined" && OS.File && OS.File.stat) {
      try {
        const stat = await OS.File.stat(path);
        return (stat as any).size || 0;
      } catch (e) {
        logFormatterFailure(redactNativeErrors, "OS.File.stat failed", e);
      }
    }
    
    // Fallback: try to use nsIFile
    try {
      const file = (Components.classes as any)["@mozilla.org/file/local;1"]
        .createInstance(Components.interfaces.nsIFile);
      file.initWithPath(path);
      if (file.exists()) {
        return file.fileSize || 0;
      }
    } catch (e) {
      logFormatterFailure(redactNativeErrors, "nsIFile method failed", e);
    }
    
    return 0;
  } catch (error) {
    logFormatterFailure(redactNativeErrors, "Error getting attachment size", error);
    return 0;
  }
}

/**
 * Formats an array of Zotero items into an array of JSON objects.
 * @param items An array of Zotero.Item objects to format.
 * @param fields Optional array of fields to include in the output for each item.
 * @returns An array of JSON objects representing the items.
 */
export async function formatItems(
  items: Zotero.Item[],
  fields?: string[],
): Promise<Array<Record<string, any>>> {
  ztoolkit.log(`[ItemFormatter] formatItems called with ${items.length} items, fields: ${fields?.join(", ") || "default"}`);
  
  try {
    const results = await Promise.all(items.map(async (item, index) => {
      try {
        ztoolkit.log(`[ItemFormatter] Processing item ${index + 1}/${items.length}: ${item.key} (${item.getField("title") || "No title"})`);
        const formatted = await formatItem(item, fields);
        ztoolkit.log(`[ItemFormatter] Successfully formatted item ${item.key}`);
        return formatted;
      } catch (error) {
        ztoolkit.log(`[ItemFormatter] Error formatting item ${item.key}: ${error}`, "error");
        // 返回基础信息而不是跳过
        return {
          key: item.key || '',
          title: 'Error formatting item',
          error: true,
          errorMessage: error instanceof Error ? error.message : String(error)
        };
      }
    }));
    
    ztoolkit.log(`[ItemFormatter] formatItems completed: ${results.length} items formatted`);
    return results;
  } catch (error) {
    ztoolkit.log(`[ItemFormatter] Fatal error in formatItems: ${error}`, "error");
    throw error;
  }
}
