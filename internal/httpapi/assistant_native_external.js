"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_native_external.go
 * 职责边界：识别工作区原生工具命令参数中会向沙箱外系统写入的操作（如 git push、gh/glab/tea 写操作、
 * curl/wget 写请求、包发布、镜像推送、集群/基础设施变更），作为审批拦截的前置判定规则。
 */

/**
 * 外部写入命令匹配规则列表（按顺序匹配并返回首个中文类别标签）。
 */
const nativeExternalWrites = [
  { label: "git push", re: /\bgit(\s+(-C|-c)\s+\S+|\s+--?[\w-]+(=\S+)?)*\s+push\b/ },
  {
    label: "GitHub CLI 写操作",
    re: /\bgh\s+(pr|issue|release|repo|gist|label|secret|variable|workflow|run|project|ruleset|cache)\s+(create|merge|close|reopen|comment|edit|review|delete|ready|lock|unlock|transfer|pin|unpin|develop|rename|archive|unarchive|fork|set|upload|enable|disable|cancel|rerun|sync|item-add|item-edit|item-delete)\b/,
  },
  {
    label: "GitHub API 写请求",
    re: /\bgh\s+api\b[^;&|\n]*(\s-X\s*|\s--method[\s=]+)['"]?(POST|PUT|PATCH|DELETE)\b|\bgh\s+api\b[^;&|\n]*\s(-f|-F|--field|--raw-field|--input)\b/,
  },
  {
    label: "GitLab CLI 写操作",
    re: /\bglab\s+(mr|issue|release|repo|label|variable|ci|schedule|snippet|milestone|incident|deploy-key|ssh-key|gpg-key|cluster|stack)\s+(create|merge|close|reopen|note|update|approve|revoke|delete|rebase|subscribe|unsubscribe|set|retry|run|cancel|trigger|play|fork|archive|transfer|upload|add|remove|save|sync|amend|push|reorder|move)\b/,
  },
  {
    label: "GitLab API 写请求",
    re: /\bglab\s+api\b[^;&|\n]*(\s-X\s*|\s--method[\s=]+)['"]?(POST|PUT|PATCH|DELETE)\b|\bglab\s+api\b[^;&|\n]*\s(-f|-F|--field|--raw-field|--input)\b/,
  },
  {
    label: "Gitea CLI 写操作",
    re: /\btea\s+(pulls?|pr|issues?|i|releases?|r|labels?|milestones?|ms|repos?|webhooks?|org|organizations?)\s+(create|c|merge|m|close|reopen|edit|e|delete|rm|approve|reject|review|fork|migrate)\b|\btea\s+(comment|c)\s/,
  },
  {
    label: "HTTP 写请求",
    re: /\bcurl\b[^;&|\n]*(\s-X\s*|\s--request[\s=]+)['"]?(POST|PUT|PATCH|DELETE)\b|\bcurl\b[^;&|\n]*\s(-d|--data[a-z-]*|-F|--form[a-z-]*|-T|--upload-file|--json)\b|\bwget\b[^;&|\n]*\s--(post-data|post-file|method|body-data|body-file)\b/,
  },
  {
    label: "发布软件包",
    re: /\b(npm|pnpm|yarn|bun|poetry|cargo)\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/,
  },
  {
    label: "推送镜像",
    re: /\b(docker|podman|buildah)\s+push\b|\bbuildx\s+build\b[^;&|\n]*\s--push\b/,
  },
  {
    label: "集群或基础设施变更",
    re: /\bkubectl\s+(apply|create|delete|patch|replace|scale|rollout|set|edit|annotate|label|drain|cordon)\b|\bhelm\s+(install|upgrade|uninstall|rollback|push)\b|\bterraform\s+(apply|destroy|import)\b/,
  },
];

/**
 * 判断原生工具调用参数中是否包含向沙箱外系统写入的命令，并返回匹配的写入类型标签。
 * @param {string|Buffer} input 工具参数 JSON。
 * @returns {[string, boolean]} [外部写入类别标签, 是否命中外部写入]。
 */
function nativeExternalWrite(input) {
  let value;
  try {
    value = JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : String(input || ""));
  } catch (_) {
    return ["", false];
  }
  const text = nativeCommandTexts(value, false).join("\n");
  if (text === "") {
    return ["", false];
  }
  for (const rule of nativeExternalWrites) {
    if (rule.re.test(text)) {
      return [rule.label, true];
    }
  }
  return ["", false];
}

/**
 * 递归从任意 JSON 参数结构中提取所有命令字段（command/cmd/argv/args/script 等）对应的文本列表。
 * @param {*} value 当前遍历的 JSON 值。
 * @param {boolean} command 当前是否位于命令字段子树内。
 * @returns {string[]} 提取出的命令文本数组。
 */
function nativeCommandTexts(value, command) {
  if (typeof value === "string") {
    return command ? [value] : [];
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      parts.push(...nativeCommandTexts(item, command));
    }
    if (command) {
      return [parts.join(" ")];
    }
    return parts;
  }
  if (value && typeof value === "object") {
    const out = [];
    for (const [key, item] of Object.entries(value)) {
      switch (key.toLowerCase()) {
        case "command":
        case "cmd":
        case "commands":
        case "argv":
        case "args":
        case "script":
        case "commandline":
        case "command_line":
          out.push(...nativeCommandTexts(item, true));
          break;
        default:
          out.push(...nativeCommandTexts(item, command));
          break;
      }
    }
    return out;
  }
  return [];
}

module.exports = {
  nativeExternalWrites,
  nativeExternalWrite,
  nativeCommandTexts,
};
