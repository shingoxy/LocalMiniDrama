const aiConfigService = require('../services/aiConfigService');
const response = require('../response');

/** 脱敏 AI 配置响应，不向浏览器返回明文 API Key 或内嵌密钥 */
function sanitizeConfig(config) {
  if (!config) return config;
  const hasApiKey = !!(config.api_key && String(config.api_key).trim());
  let settings = config.settings;
  let hasKlingAccessKey = false;
  let hasKlingSecret = false;
  let hasAccessKeyId = false;
  let hasSecretAccessKey = false;
  if (settings) {
    try {
      const parsed = typeof settings === 'string' ? JSON.parse(settings) : { ...settings };
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        hasKlingAccessKey = !!(parsed.kling_access_key && String(parsed.kling_access_key).trim());
        hasKlingSecret = !!(parsed.kling_secret_key && String(parsed.kling_secret_key).trim());
        hasAccessKeyId = !!(parsed.access_key_id && String(parsed.access_key_id).trim());
        hasSecretAccessKey = !!(parsed.secret_access_key && String(parsed.secret_access_key).trim());
        if (hasKlingAccessKey) delete parsed.kling_access_key;
        if (hasKlingSecret) delete parsed.kling_secret_key;
        if (hasAccessKeyId) delete parsed.access_key_id;
        if (hasSecretAccessKey) delete parsed.secret_access_key;
        settings = typeof config.settings === 'string' ? JSON.stringify(parsed) : parsed;
      }
    } catch (_) {}
  }
  return {
    ...config,
    api_key: '',
    has_api_key: hasApiKey,
    settings,
    has_kling_access_key: hasKlingAccessKey,
    has_kling_secret_key: hasKlingSecret,
    has_access_key_id: hasAccessKeyId,
    has_secret_access_key: hasSecretAccessKey,
  };
}

/** 复用已保存密钥时校验目标 base_url 与库内源站 origin 一致，防止借 config_id 把密钥外发到任意地址 */
function assertSameOriginWhenReusingSecret(savedUrl, targetUrl) {
  let savedOrigin;
  let targetOrigin;
  try {
    savedOrigin = new URL(String(savedUrl || '')).origin;
    targetOrigin = new URL(String(targetUrl || '')).origin;
  } catch (_) {
    return { ok: false, error: 'Base URL 格式无效' };
  }
  if (savedOrigin !== targetOrigin) {
    return { ok: false, error: '修改 Base URL 后请重新填写 API Key 再测试' };
  }
  return { ok: true };
}

function list(db) {
  return (req, res) => {
    const list = aiConfigService.listConfigs(db, req.query.service_type);
    response.success(res, list.map(sanitizeConfig));
  };
}

function get(db) {
  return (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return response.badRequest(res, '无效的配置ID');
    const config = aiConfigService.getConfig(db, id);
    if (!config) return response.notFound(res, '配置不存在');
    response.success(res, sanitizeConfig(config));
  };
}

function vendorLock(cfg) {
  return (req, res) => {
    const status = aiConfigService.getVendorLockStatus(cfg);
    response.success(res, status);
  };
}

function create(db, log, cfg) {
  return (req, res) => {
    if (aiConfigService.getVendorLockStatus(cfg).enabled) {
      return response.badRequest(res, '当前为厂商锁定模式，不允许添加配置');
    }
    const body = req.body || {};
    if (!body.service_type || !body.name || !body.provider || !body.base_url) {
      return response.badRequest(res, '缺少必填字段: service_type, name, provider, base_url');
    }
    if (body.api_key === undefined || body.api_key === null) {
      return response.badRequest(res, '缺少必填字段: api_key');
    }
    try {
      const config = aiConfigService.createConfig(db, log, {
        ...body,
        model: body.model ?? [],
      });
      response.created(res, sanitizeConfig(config));
    } catch (err) {
      log.errorw('Create AI config failed', { error: err.message });
      response.internalError(res, '创建失败');
    }
  };
}

function update(db, log, cfg) {
  return (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return response.badRequest(res, '无效的配置ID');

    let body = req.body || {};
    // 锁定模式下只允许修改 api_key、default_model、is_default
    if (aiConfigService.getVendorLockStatus(cfg).enabled) {
      const allowed = {};
      if (body.api_key !== undefined) allowed.api_key = body.api_key;
      if (body.default_model !== undefined) allowed.default_model = body.default_model;
      if (body.is_default !== undefined) allowed.is_default = body.is_default;
      body = allowed;
    }

    const config = aiConfigService.updateConfig(db, log, id, body);
    if (!config) return response.notFound(res, '配置不存在');
    response.success(res, sanitizeConfig(config));
  };
}

function remove(db, log, cfg) {
  return (req, res) => {
    if (aiConfigService.getVendorLockStatus(cfg).enabled) {
      return response.badRequest(res, '当前为厂商锁定模式，不允许删除配置');
    }
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return response.badRequest(res, '无效的配置ID');
    const ok = aiConfigService.deleteConfig(db, log, id);
    if (!ok) return response.notFound(res, '配置不存在');
    response.success(res, { message: '删除成功' });
  };
}

function bulkUpdateKey(db, log, cfg) {
  return (req, res) => {
    if (!aiConfigService.getVendorLockStatus(cfg).enabled) {
      return response.badRequest(res, '批量换Key仅在厂商锁定模式下可用');
    }
    const { api_key } = req.body || {};
    if (!api_key || !api_key.trim()) {
      return response.badRequest(res, '请提供新的 API Key');
    }
    try {
      const count = aiConfigService.bulkUpdateApiKey(db, log, api_key.trim());
      response.success(res, { updated: count, message: `已更新 ${count} 条配置的 API Key` });
    } catch (err) {
      log.error('Bulk update api_key failed', { error: err.message });
      response.internalError(res, '批量换Key失败');
    }
  };
}

function testConnection(db, log) {
  return async (req, res) => {
    const reqBody = req.body || {};
    const saved = reqBody.config_id ? aiConfigService.getConfig(db, Number(reqBody.config_id)) : null;
    const body = { ...saved, ...reqBody };
    const reusingSavedKey = !reqBody.api_key && !!saved?.api_key;
    if (reusingSavedKey) {
      const originCheck = assertSameOriginWhenReusingSecret(saved.base_url, body.base_url);
      if (!originCheck.ok) return response.badRequest(res, originCheck.error);
      body.api_key = saved.api_key;
    }
    if (!body.base_url || !body.api_key) {
      return response.badRequest(res, '缺少 base_url 或 api_key');
    }
    try {
      await aiConfigService.testConnection({
        base_url: body.base_url,
        api_key: body.api_key,
        model: body.model,
        provider: body.provider,
        endpoint: body.endpoint,
        service_type: body.service_type,
        settings: body.settings,
      }, db);
      response.success(res, { message: '连接测试成功' });
    } catch (err) {
      log.error('AI config test connection failed', { error: err.message });
      response.badRequest(res, '连接测试失败: ' + (err.message || '未知错误'));
    }
  };
}

function fetchModels(db, log) {
  return async (req, res) => {
    const reqBody = req.body || {};
    const saved = reqBody.config_id ? aiConfigService.getConfig(db, Number(reqBody.config_id)) : null;
    const body = { ...saved, ...reqBody };
    const reusingSavedKey = !reqBody.api_key && !!saved?.api_key;
    if (reusingSavedKey) {
      const originCheck = assertSameOriginWhenReusingSecret(saved.base_url, body.base_url);
      if (!originCheck.ok) return response.badRequest(res, originCheck.error);
      body.api_key = saved.api_key;
    }
    if (!body.base_url || !body.api_key) {
      return response.badRequest(res, '缺少 base_url 或 api_key');
    }
    try {
      const result = await aiConfigService.fetchAvailableModels({
        base_url: body.base_url,
        api_key: body.api_key,
        provider: body.provider,
        api_protocol: body.api_protocol,
        service_type: body.service_type,
      }, db);
      response.success(res, result);
    } catch (err) {
      log.error('AI config fetch models failed', { error: err.message });
      response.badRequest(res, err.message || '拉取模型列表失败');
    }
  };
}

/** ModelArk / 方舟私有资产库：代理调用 CreateAssetGroup、ListAssets 等（与官方 Action 名一致） */
function modelArkAsset(db, log) {
  return async (req, res) => {
    const body = req.body || {};
    const action = (body.action || '').toString().trim();
    const saved = body.config_id ? aiConfigService.getConfig(db, Number(body.config_id)) : null;
    let savedSettings = {};
    if (saved?.settings) {
      try {
        const parsed = typeof saved.settings === 'string' ? JSON.parse(saved.settings) : saved.settings;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) savedSettings = parsed;
      } catch (_) {}
    }
    const targetBaseUrl = body.base_url || saved?.base_url;
    const reusingSavedCred = !!saved && (
      (!body.api_key && !!saved.api_key) ||
      (!body.access_key_id && !!savedSettings.access_key_id) ||
      (!body.secret_access_key && !!savedSettings.secret_access_key)
    );
    if (reusingSavedCred && body.base_url) {
      const originCheck = assertSameOriginWhenReusingSecret(saved.base_url, targetBaseUrl);
      if (!originCheck.ok) return response.badRequest(res, originCheck.error);
    }
    try {
      const { assertSafeEndpointUrl } = require('../utils/remoteUrlGuard');
      await assertSafeEndpointUrl(targetBaseUrl, { allowLoopback: true, rejectSelfPort: true });
      const modelArkAssetProxyService = require('../services/modelArkAssetProxyService');
      const data = await modelArkAssetProxyService.callModelArkAsset(
        {
          base_url: targetBaseUrl,
          api_key: body.api_key || saved?.api_key,
          action,
          body: body.payload,
          path_mode: body.path_mode,
          http_method: body.http_method,
          api_version: body.api_version,
          auth_mode: body.auth_mode,
          access_key_id: body.access_key_id || savedSettings?.access_key_id,
          secret_access_key: body.secret_access_key || savedSettings?.secret_access_key,
          sign_region: body.sign_region,
          sign_service: body.sign_service,
          session_token: body.session_token,
          project_name: body.project_name,
        },
        log
      );
      response.success(res, data);
    } catch (err) {
      log.error('model-ark-asset proxy failed', { error: err.message, action });
      const status = err.status >= 400 && err.status < 600 ? err.status : 400;
      return response.error(res, status, 'MODEL_ARK_ASSET', err.message || '请求失败', err.payload);
    }
  };
}

/** 即梦2角色认证：代理 GET 素材列表（表单未保存也可用当前填写的网关与 Token；编辑态可传 config_id 复用库内密钥） */
function listJimeng2MaterialAssets(db, log) {
  return async (req, res) => {
    const body = req.body || {};
    const saved = body.config_id ? aiConfigService.getConfig(db, Number(body.config_id)) : null;
    const base_url = (body.base_url || saved?.base_url || '').toString().trim().replace(/\/$/, '');
    const { normalizeMaterialHubToken } = require('../services/jimengMaterialHubService');
    const reusingSavedToken = !body.api_key && !!saved?.api_key;
    if (reusingSavedToken && body.base_url) {
      const originCheck = assertSameOriginWhenReusingSecret(saved.base_url, base_url);
      if (!originCheck.ok) return response.badRequest(res, originCheck.error);
    }
    let api_key = normalizeMaterialHubToken(body.api_key || saved?.api_key || '');
    if (!base_url || !api_key) {
      return response.badRequest(res, '请先填写网关 URL 与 Token');
    }
    try {
      const { assertSafeEndpointUrl } = require('../utils/remoteUrlGuard');
      await assertSafeEndpointUrl(base_url, { allowLoopback: true, rejectSelfPort: true });
    } catch (err) {
      return response.badRequest(res, err.message || '网关地址不合法');
    }
    const jimengMaterialHubService = require('../services/jimengMaterialHubService');
    const ctx = { baseUrl: base_url, token: api_key };
    const r = await jimengMaterialHubService.listAssets(ctx, { limit: body.limit, cursor: body.cursor }, log);
    if (!r.ok) {
      return response.badRequest(res, String(r.error || '列出素材失败').slice(0, 800));
    }
    response.success(res, r.data);
  };
}

module.exports = function aiConfigRoutes(db, log, cfg) {
  return {
    list: list(db),
    get: get(db),
    vendorLock: vendorLock(cfg),
    create: create(db, log, cfg),
    applyWesternPreset: (req, res) => {
      if (aiConfigService.getVendorLockStatus(cfg).enabled) return response.badRequest(res, '当前为厂商锁定模式，不允许添加配置');
      try {
        response.success(res, require('../services/westernShortDramaPreset').applyPreset(db, log));
      } catch (err) {
        log.errorw('Apply western short drama preset failed', { error: err.message });
        response.internalError(res, '创建欧美短剧配置模板失败');
      }
    },
    update: update(db, log, cfg),
    delete: remove(db, log, cfg),
    testConnection: testConnection(db, log),
    fetchModels: fetchModels(db, log),
    listJimeng2MaterialAssets: listJimeng2MaterialAssets(db, log),
    modelArkAsset: modelArkAsset(db, log),
    bulkUpdateKey: bulkUpdateKey(db, log, cfg),
  };
};
