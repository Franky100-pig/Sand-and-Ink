/* 墨息 · Ink Quiet — 短视频录制（离线）
 *
 * 把用户的“创作过程”录成一段约 15 秒的小视频（优先 MP4，退而 WebM）。
 * 设计立场：
 *   - 纯前端、零网络、零文件依赖——画面来自页面里的两块画布，编码用浏览器内置
 *     MediaRecorder + captureStream，音景由 Web Audio 实时合成（见 src/sound.js），
 *     没有任何上传或外部库。
 *   - “约 15 秒”是硬约束：无论用户实际画了 5 秒还是 5 分钟，导出都固定 ≈15s。
 *     做法：录制时把合成画面存成 JPEG 帧；导出时把 N 帧按索引映射到 450 个输出帧
 *     （30fps × 15s），于是长过程被压缩、短过程被放慢。
 *   - 采样从满 30fps 起步：源帧数 ≥ 输出帧数（450）时，每张输出帧都拿到不同的源帧，
 *     画面顺滑。缓冲到上限就抽稀一半并把间隔翻倍，于是内存严格有界、录制时长不受限，
 *     代价只是「近处密、远处疏」的延时摄影节奏。
 *     固定低采样率会让每帧被重复播放多次，成片看起来「一帧一帧」。
 *   - 输出帧用 requestFrame() 精确产出，不靠 30fps 采样器轮询，避免重复/漏帧。
 *   - 画质可选 720p / 1080p：录制开始时锁定最长边，抓帧与导出共用同一尺寸。
 *   - 有声视频：导出时另起一条纯合成的雨 / 潮音轨（只进录制流，不外放），
 *     与视频轨合并给 MediaRecorder；浏览器不支持混音时自动退为无声，不影响导出。
 *   - 导出进度逐帧回调（0–100%），界面显示百分比。
 *   - 不评分、不裁剪、不失败：录太短只是温和提示，不会报错崩溃。
 */
(function () {
  'use strict'

  var OUT_FPS = 30            // 导出帧率
  var TARGET_SEC = 15         // 目标时长（秒）
  var TOTAL_FRAMES = OUT_FPS * TARGET_SEC   // 450 个输出帧
  var FRAME_BUDGET = 1200     // 帧缓冲上限（≈40 秒 @30fps）
  // 起始采样间隔 = 30fps。特意减 1ms：rAF 步长约 16.67ms，两个步长正好是 33.33ms，
  // 卡在阈值上会因浮点误差时常判不过，实际掉到 ~25fps。留 1ms 余量可稳定拿到 30fps。
  var MIN_INTERVAL = 1000 / OUT_FPS - 1
  var LONGEST = 720           // 默认导出最长边（像素）
  var RESOLUTIONS = [720, 1080]

  function nowMs() {
    return (typeof performance !== 'undefined' ? performance.now() : Date.now())
  }

  // 抽稀：保留偶数帧（时间上均匀）+ 最新一帧，长度约减半。
  // 最新帧必须留 —— 否则抽稀会把刚画完的状态丢掉。
  function thinFrames(frames) {
    var n = frames.length
    if (n <= 2) return frames.slice()
    var kept = []
    for (var i = 0; i < n; i += 2) kept.push(frames[i])
    if (kept[kept.length - 1] !== frames[n - 1]) kept.push(frames[n - 1])
    return kept
  }

  function supported() {
    return (typeof MediaRecorder !== 'undefined') &&
      typeof HTMLCanvasElement !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function'
  }

  // 编码格式候选：MP4(H.264) 优先——最常见，相册 / 微信 / iOS 直接能播能转，
  // 也免得手机上还要拿 WebM 去转码。浏览器不支持就逐级退到 WebM：
  // Safari / Chrome / Edge 会用上 MP4，Firefox 只支持 WebM，会自动落到后三个。
  var MIME_CANDS = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ]
  // 带音轨时优先尝试含音频编码的复合 MIME，失败再退回上面的纯视频候选。
  var MIME_AUDIO_CANDS = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus'
  ]

  function pickMime() {
    if (!supported()) return null
    for (var i = 0; i < MIME_CANDS.length; i++) {
      try { if (MediaRecorder.isTypeSupported(MIME_CANDS[i])) return MIME_CANDS[i] } catch (e) {}
    }
    return null
  }

  // isTypeSupported 有时过于乐观（报 true 但构造失败），所以逐个真造一次，
  // 哪个真的能建起来就用哪个。全都不行返回 null。
  function chooseRecorder(stream, withAudio) {
    var list = (withAudio ? MIME_AUDIO_CANDS.concat(MIME_CANDS) : MIME_CANDS)
    for (var i = 0; i < list.length; i++) {
      var m = list[i]
      try { if (!MediaRecorder.isTypeSupported(m)) continue } catch (e) { continue }
      try {
        return {
          rec: new MediaRecorder(stream, { mimeType: m, videoBitsPerSecond: 4000000 }),
          mime: m,
          audio: MIME_AUDIO_CANDS.indexOf(m) >= 0,
        }
      } catch (e2) { /* 这个格式建不起来，试下一个 */ }
    }
    return null
  }

  // 为成片单独合成一条雨 / 潮音轨：复用 Soundscape 的噪声预置，但输出只接到
  // MediaStreamAudioDestinationNode，不接扬声器（用户没开声音时也不会突然外放）。
  function createAmbienceStream(preset) {
    if (!preset || preset === 'off') return null
    var SS = window.Soundscape
    if (!SS || typeof SS.createAmbience !== 'function') return null
    var AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return null
    var ctx = typeof SS.context === 'function' ? SS.context() : null
    var own = false
    if (!ctx) { ctx = new AC(); own = true }
    try { if (ctx.state === 'suspended') ctx.resume() } catch (e) {}
    var dest
    try { dest = ctx.createMediaStreamDestination() } catch (e) { if (own) ctx.close(); return null }
    var gain = ctx.createGain()
    var vol = (typeof SS.volume === 'number') ? SS.volume : 0.5
    var peak = Math.max(0.05, Math.min(0.7, vol * 0.6))
    var t = ctx.currentTime
    gain.gain.setValueAtTime(0.0001, t)
    gain.gain.linearRampToValueAtTime(peak, t + 0.25)              // 缓入
    gain.gain.setValueAtTime(peak, t + TARGET_SEC)
    gain.gain.linearRampToValueAtTime(0.0001, t + TARGET_SEC + 0.3) // 缓出
    gain.connect(dest)
    var amb = SS.createAmbience(preset, ctx, gain)
    if (!amb) { if (own) ctx.close(); return null }
    return {
      stream: dest.stream,
      stop: function () {
        try { amb.stop() } catch (e) {}
        try { gain.disconnect(); dest.disconnect() } catch (e) {}
        if (own) { try { ctx.close() } catch (e) {} }
      },
    }
  }

  function blobToBitmap(b) {
    if (window.createImageBitmap) return window.createImageBitmap(b)
    return new Promise(function (res, rej) {
      var img = new Image()
      img.onload = function () { res(img) }
      img.onerror = rej
      img.src = URL.createObjectURL(b)
    })
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

  // 进度回调：只在整数百分比变化时上报，避免每帧都刷一次 DOM
  function makeReporter(onProgress) {
    var last = -1
    return function (p) {
      if (typeof onProgress !== 'function') return
      var v = Math.round(p)
      if (v === last) return
      last = v
      try { onProgress(v) } catch (e) {}
    }
  }

  var Movie = {
    _rec: false,
    _frames: [],          // 录制期间累积的 JPEG Blob
    _lastCap: 0,
    _grab: null,          // 提供合成画布的回调
    _longest: LONGEST,    // 本次录制锁定的导出最长边
    _capCv: null,
    _capCtx: null,

    supported: supported,
    isRecording: function () { return this._rec },
    frameCount: function () { return this._frames.length },
    resolutions: RESOLUTIONS,

    // 格式候选顺序（测试用）：MP4 必须排在 WebM 前面
    _candidates: MIME_CANDS,
    _audioCandidates: MIME_AUDIO_CANDS,
    _pickMime: pickMime,
    _createAmbienceStream: createAmbienceStream,
    _makeReporter: makeReporter,
    // 抽稀 / 帧预算（测试用）
    _thinFrames: thinFrames,
    _frameBudget: FRAME_BUDGET,
    _minInterval: MIN_INTERVAL,
    _defaultLongest: LONGEST,
    _totalFrames: TOTAL_FRAMES,

    // 缓冲满了就抽稀一半，并把采样间隔翻倍：内存严格有界，录制时长不受限。
    // 副产物是「近处密、远处疏」—— 开头快速掠过、收尾更接近真实速度，正合适。
    _thin: function () {
      this._frames = thinFrames(this._frames)
      this._interval *= 2
    },

    // 把源帧索引映射到 450 个输出帧（最近邻）。N<=1 时恒为 0。供测试与编码共用。
    _mapIndex: function (i, n) {
      if (n <= 1) return 0
      return Math.min(n - 1, Math.floor(i / (TOTAL_FRAMES - 1) * (n - 1)))
    },

    // opts.longest：本次录制锁定的最长边（720 / 1080），录制中不可再变
    start: function (grab, opts) {
      if (!supported()) return { ok: false, reason: 'unsupported' }
      var want = opts && opts.longest ? Number(opts.longest) : LONGEST
      this._longest = RESOLUTIONS.indexOf(want) >= 0 ? want : LONGEST
      this._rec = true
      this._frames = []
      this._lastCap = 0
      this._t0 = nowMs()
      this._pending = false
      this._interval = MIN_INTERVAL
      this._grab = grab
      return { ok: true, longest: this._longest }
    },

    // 由主循环每帧调用；按 _interval 节流（满 30fps 起步，缓冲满后逐次减半），
    // 把合成画面存成 JPEG Blob。
    capture: function (src) {
      if (!this._rec || !src || this._pending) return
      var now = nowMs()
      if (now - this._lastCap < this._interval) return
      this._lastCap = now
      var w = src.width || 800, h = src.height || 600
      var longest = this._longest || LONGEST
      var scale = Math.min(1, longest / Math.max(w, h))
      var cw = Math.max(2, Math.round(w * scale))
      var ch = Math.max(2, Math.round(h * scale))
      if (!this._capCv) {
        this._capCv = document.createElement('canvas')
        this._capCtx = this._capCv.getContext('2d')
      }
      this._capCv.width = cw
      this._capCv.height = ch
      try { this._capCtx.drawImage(src, 0, 0, cw, ch) } catch (e) { return }
      var self = this
      // toBlob 异步。同一时刻只允许一个在途，保证 push 顺序与抓取顺序一致
      // （否则高采样率下回调可能乱序，成片会跳针）。
      this._pending = true
      this._capCv.toBlob(function (b) {
        self._pending = false
        if (!b) return
        self._frames.push(b)
        if (self._frames.length >= FRAME_BUDGET) self._thin()
      }, 'image/jpeg', 0.7)
    },

    // opts.onProgress(pct)：0–100 逐帧回调；opts.ambience：'rain' / 'tide' / 'off'
    stop: function (opts) {
      if (!this._rec) return Promise.resolve({ ok: false, reason: 'not-recording' })
      this._rec = false
      var o = typeof opts === 'function' ? { onProgress: opts } : (opts || {})
      var frames = this._frames
      this._frames = []
      if (!supported()) return Promise.resolve({ ok: false, reason: 'unsupported' })
      if (frames.length < 2) return Promise.resolve({ ok: false, reason: 'too-short', count: frames.length })
      if (!pickMime()) return Promise.resolve({ ok: false, reason: 'no-mime' })
      return encode(frames, o)
    }
  }

  // 把 N 帧重新定时为 450 输出帧（≈15s），实时绘制进输出画布并由 MediaRecorder 采集。
  function encode(frames, opts) {
    var progress = makeReporter(opts.onProgress)
    progress(0)

    return blobToBitmap(frames[0]).then(function (first) {
      var w = first.width, h = first.height
      if (first.close) first.close()
      var out = document.createElement('canvas')
      out.width = w
      out.height = h
      var octx = out.getContext('2d')
      var stream
      try { stream = out.captureStream(0) } catch (e) { return Promise.resolve({ ok: false, reason: 'capturestream', err: String(e) }) }
      // captureStream(0) = 只有 requestFrame() 时才产出一帧 —— 每张画上去的画面都精确变成一帧视频，
      // 不会被 30fps 采样器重复或漏掉（编码耗时抖动会让它重复采样同一帧，是画面「顿」的第二个来源）。
      // 不支持 requestFrame 的浏览器退回按帧率自动采样。
      var track = stream.getVideoTracks && stream.getVideoTracks()[0]
      var manual = !!(track && typeof track.requestFrame === 'function')
      if (!manual) {
        try { stream = out.captureStream(OUT_FPS) } catch (e) { return Promise.resolve({ ok: false, reason: 'capturestream', err: String(e) }) }
      }

      // 有声视频：另起一条纯合成音景，合并进录制流；不支持就静静退成无声。
      var audio = createAmbienceStream(opts.ambience)
      function stopAudio() { if (audio) { audio.stop(); audio = null } }
      var hasAudio = false
      if (audio && typeof MediaStream !== 'undefined' && stream.getVideoTracks) {
        var at = audio.stream.getAudioTracks && audio.stream.getAudioTracks()
        if (at && at.length) {
          try {
            var mixed = new MediaStream()
            stream.getVideoTracks().forEach(function (t) { mixed.addTrack(t) })
            at.forEach(function (t) { mixed.addTrack(t) })
            stream = mixed
            hasAudio = true
          } catch (e) { hasAudio = false }
        }
      }
      // 优先 MP4，构造失败自动退到下一个候选（见 MIME_CANDS）
      var picked = chooseRecorder(stream, hasAudio)
      if (!picked && hasAudio) {
        // 有些浏览器不支持带音轨的 MP4/WebM 组合：退为纯视频，保证导出不失败
        stopAudio()
        hasAudio = false
        stream = out.captureStream(manual ? 0 : OUT_FPS)
        picked = chooseRecorder(stream, false)
      }
      if (!picked) { stopAudio(); return Promise.resolve({ ok: false, reason: 'mediarecorder' }) }
      var rec = picked.rec
      var mime = picked.mime
      hasAudio = hasAudio && picked.audio

      var chunks = []
      rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data) }
      var stopped = new Promise(function (res) { rec.onstop = res })

      rec.start(100)

      // 解码 LRU 缓存：避免一次性解码上千帧撑爆内存
      var cache = new Map()
      var MAXC = 24
      function getB(idx) {
        if (cache.has(idx)) {
          var b = cache.get(idx)
          cache.delete(idx)
          cache.set(idx, b)
          return Promise.resolve(b)
        }
        return blobToBitmap(frames[idx]).then(function (bm) {
          cache.set(idx, bm)
          if (cache.size > MAXC) {
            var k = cache.keys().next().value
            var old = cache.get(k)
            cache.delete(k)
            if (old.close) old.close()
          }
          return bm
        })
      }

      var n = frames.length
      var frameMs = 1000 / OUT_FPS
      var chain = Promise.resolve()
      for (var i = 0; i < TOTAL_FRAMES; i++) {
        (function (ii) {
          chain = chain.then(function () {
            var si = Movie._mapIndex(ii, n)
            return getB(si).then(function (bm) {
              var t0 = nowMs()
              octx.drawImage(bm, 0, 0, w, h)
              if (manual) { try { track.requestFrame() } catch (e) {} }
              progress((ii + 1) / TOTAL_FRAMES * 99)
              // 扣掉解码 / 绘制耗时，让 450 帧真的落在 ≈15 秒上
              return sleep(Math.max(0, frameMs - (nowMs() - t0)))
            })
          })
        })(i)
      }

      return chain.then(function () {
        rec.stop()
        return stopped
      }).then(function () {
        stopAudio()
        cache.forEach(function (b) { if (b.close) b.close() })
        cache.clear()
        if (!chunks.length) return { ok: false, reason: 'empty' }
        var blob = new Blob(chunks, { type: mime })
        var ext = (mime.indexOf('mp4') >= 0) ? 'mp4' : 'webm'
        var ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        var name = 'ink-quiet-movie-' + ts + '.' + ext
        var url = URL.createObjectURL(blob)
        var a = document.createElement('a')
        a.href = url
        a.download = name
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(function () { URL.revokeObjectURL(url) }, 8000)
        progress(100)
        return { ok: true, name: name, size: blob.size, frames: n, seconds: TARGET_SEC, width: w, height: h, hasAudio: hasAudio }
      }, function (err) {
        stopAudio()
        cache.forEach(function (b) { if (b.close) b.close() })
        cache.clear()
        try { rec.stop() } catch (e) {}
        throw err
      })
    })
  }

  window.Movie = Movie
})()
