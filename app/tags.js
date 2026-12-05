/*
 * 标签与搜索判定（浏览器 / 静态页 / Node 共用）
 *
 * 候选已经过抓取规则筛选（开放 + 非废墟 + 无议员），这里的标签只负责
 * 视图层的再筛选，不参与抓取判定。
 */
(function (root) {
  'use strict';

  // 「开放」是默认前提：候选行本身已经通过开放判定，旧数据/缺字段时不要误删。
  var DEFAULT_IDS = ['open'];

  var TAGS = [
    {
      id: 'open', label: '开放', badge: null, tone: '',
      test: function (row, detail) {
        var st = detail && detail.status;
        if (!st || typeof st.isOpen !== 'boolean') return true;
        return st.isOpen === true;
      }
    },
    {
      id: 'public', label: '公开', badge: null, tone: '',
      test: function (row, detail) {
        return !!(detail && detail.status && detail.status.isPublic === true);
      }
    },
    {
      id: 'sale', label: '出售', badge: '出售', tone: 'warn',
      test: function (row, detail) {
        return !!(detail && detail.status && detail.status.isForSale === true);
      }
    },
    {
      id: 'capital', label: '首都', badge: '首都', tone: '',
      test: function (row, detail) {
        return !!(detail && detail.status && detail.status.isCapital === true);
      }
    },
    {
      id: 'oc', label: '超额', badge: '超额', tone: 'warn',
      test: function (row, detail) {
        return !!(detail && detail.status && detail.status.isOverClaimed === true);
      }
    }
  ];

  function byId(id) {
    for (var i = 0; i < TAGS.length; i++) if (TAGS[i].id === id) return TAGS[i];
    return null;
  }

  function detailFor(row, details) {
    return (details && details[row.id]) || null;
  }

  function match(row, id, details) {
    var t = byId(id);
    return !!(t && t.test(row, detailFor(row, details)));
  }

  function matchAll(row, ids, details) {
    if (!ids || !ids.length) return true;
    for (var i = 0; i < ids.length; i++) {
      var t = byId(ids[i]);
      if (!t || !t.test(row, detailFor(row, details))) return false;
    }
    return true;
  }

  /** rows 由调用方先按搜索/时间过滤；返回「当前选择下再选 id」的条数 */
  function countFor(rows, selected, id, details) {
    var ids = selected || [];
    var set = ids.indexOf(id) >= 0 ? ids : ids.concat([id]);
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      if (matchAll(rows[i], set, details)) n++;
    }
    return n;
  }

  function badges(row, details) {
    var out = [];
    for (var i = 0; i < TAGS.length; i++) {
      var t = TAGS[i];
      if (t.badge && t.test(row, detailFor(row, details))) out.push(t);
    }
    return out;
  }

  /** 搜索城镇名 / 国家 / 市长，大小写不敏感的子串匹配 */
  function queryMatch(row, q) {
    var s = (q == null ? '' : String(q)).trim().toLowerCase();
    if (!s) return true;
    var fields = [row.town, row.nation, row.mayor];
    for (var i = 0; i < fields.length; i++) {
      if (fields[i] != null && String(fields[i]).toLowerCase().indexOf(s) >= 0) return true;
    }
    return false;
  }

  var EMC_TAGS = {
    TAGS: TAGS,
    DEFAULT_IDS: DEFAULT_IDS,
    match: match,
    matchAll: matchAll,
    countFor: countFor,
    badges: badges,
    queryMatch: queryMatch
  };

  root.EMC_TAGS = EMC_TAGS;
  if (typeof module !== 'undefined' && module.exports) module.exports = EMC_TAGS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
