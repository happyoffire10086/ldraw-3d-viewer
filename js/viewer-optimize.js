// 查看器性能优化：把参考站 LDRLoader 的「每零件 1 mesh + 2 line」结构，
// 在每个步骤组（step group）内按颜色/材质合并，大幅降低 draw call。
// 参考站 LDRLoader 无任何合并（大模型 12.7 万 draw call），且每个零件
// 有独立的 material 实例（即使同色）。此脚本按「颜色 hex + 透明 + side」
// 分组三角形、按「条件线 + 边缘色 hex」分组线段，保留 118 个 step group
// 的步骤导航语义（导航按 group 级显隐，不受影响）。
//
// v2 优化：合并时「内联变换」——不再 clone 几何再 applyMatrix4（那是
// 2 次整数组拷贝 + 2 次整数组变换），而是直接在拷贝进合并数组的同时做
// position/normal/control 变换（1 次读写），merge 耗时约降 3 倍。
//
// 注入点：viewer.html 主应用 w 回调（模型加载完成）里
//   qn.add(Fe),Fe.updateMatrixWorld(!0),mf(),__jimuOptimize&&__jimuOptimize(Fe),
// 由 extract-viewer.js 在打包时注入该调用与 <script src="js/viewer-optimize.js">。
(function () {
  'use strict';
  if (window.__jimuOptimize) return; // 防重复加载

  function isDrawable(o) {
    return (o.isMesh || o.isLineSegments) && o.material && o.geometry &&
      o.geometry.attributes && o.geometry.attributes.position;
  }

  function getMat(o) {
    return Array.isArray(o.material) ? o.material[0] : o.material;
  }

  function colorHex(c) {
    return (c && c.getHexString) ? c.getHexString() : '';
  }

  // 计算 Matrix4 的 3x3 线性部分的逆转置（法线矩阵），返回 9 元素（行主序）。
  // Matrix4.elements 列主序：col0=[e0,e1,e2], col1=[e4,e5,e6], col2=[e8,e9,e10]。
  // 3x3 线性部分（行=输出分量）: a=e0,b=e4,c=e8 / d=e1,e=e5,f=e9 / g=e2,h=e6,i=e10。
  function normalMatrixElements(e) {
    var a = e[0], b = e[4], c = e[8];
    var d = e[1], ee = e[5], f = e[9];
    var g = e[2], h = e[6], i = e[10];
    var det = a * (ee * i - f * h) - b * (d * i - f * g) + c * (d * h - ee * g);
    var invDet = (det === 0 || isNaN(det)) ? 0 : 1 / det;
    // N = (L^-1)^T = cofactor(L)/det（行主序）
    return [
      (ee * i - f * h) * invDet, (f * g - d * i) * invDet, (d * h - ee * g) * invDet,
      (c * h - b * i) * invDet, (a * i - c * g) * invDet, (b * g - a * h) * invDet,
      (b * f - c * ee) * invDet, (c * d - a * f) * invDet, (a * ee - b * d) * invDet
    ];
  }

  // 合并一组几何（items = [{srcGeom, rel, ...}]），内联变换 position/normal/control。
  function mergeTransformed(items) {
    var first = items[0].srcGeom;
    var merged = new first.constructor();
    var names = Object.keys(first.attributes);
    var totalVerts = 0;
    for (var k = 0; k < items.length; k++) totalVerts += items[k].srcGeom.attributes.position.count;

    for (var a = 0; a < names.length; a++) {
      var name = names[a];
      var attr0 = first.attributes[name];
      var itemSize = attr0.itemSize;
      var ArrayCtor = attr0.array.constructor;
      var mergedArray = new ArrayCtor(totalVerts * itemSize);
      var off = 0;
      var isPos = (name === 'position' || name === 'control0' || name === 'control1');
      var isNormal = (name === 'normal');

      for (var k = 0; k < items.length; k++) {
        var g = items[k].srcGeom;
        var attr = g.attributes[name];
        var cnt = attr ? attr.count : 0;
        if (attr && cnt > 0 && itemSize >= 3 && (isPos || isNormal)) {
          var src = attr.array;
          var e = items[k].rel.elements;
          if (isPos) {
            // position / control 点：线性变换 + 平移
            var m00 = e[0], m01 = e[4], m02 = e[8], m03 = e[12];
            var m10 = e[1], m11 = e[5], m12 = e[9], m13 = e[13];
            var m20 = e[2], m21 = e[6], m22 = e[10], m23 = e[14];
            for (var j = 0; j < cnt; j++) {
              var p = j * itemSize;
              var x = src[p], y = src[p + 1], z = src[p + 2];
              var o = (off + j) * itemSize;
              mergedArray[o] = m00 * x + m01 * y + m02 * z + m03;
              mergedArray[o + 1] = m10 * x + m11 * y + m12 * z + m13;
              mergedArray[o + 2] = m20 * x + m21 * y + m22 * z + m23;
              for (var w = 3; w < itemSize; w++) mergedArray[o + w] = src[p + w];
            }
          } else {
            // normal：逆转置变换 + 归一化。rigid（det=±1）时逆转置=旋转本身、模长不变，
            // 跳过 sqrt 归一化（省每顶点 1 次 sqrt + 3 次除法）。
            // 注意变量名带 _m 前缀，避免与外层循环变量 a、g 冲突。
            var _m0 = e[0], _m1 = e[4], _m2 = e[8];
            var _m3 = e[1], _m4 = e[5], _m5 = e[9];
            var _m6 = e[2], _m7 = e[6], _m8 = e[10];
            var detN = _m0 * (_m4 * _m8 - _m5 * _m7) - _m1 * (_m3 * _m8 - _m5 * _m6) + _m2 * (_m3 * _m7 - _m4 * _m6);
            var isRigid = Math.abs(Math.abs(detN) - 1) < 1e-3;
            var n00, n01, n02, n10, n11, n12, n20, n21, n22;
            if (isRigid) {
              n00 = _m0; n01 = _m1; n02 = _m2;
              n10 = _m3; n11 = _m4; n12 = _m5;
              n20 = _m6; n21 = _m7; n22 = _m8;
            } else {
              var nm = normalMatrixElements(e);
              n00 = nm[0]; n01 = nm[1]; n02 = nm[2];
              n10 = nm[3]; n11 = nm[4]; n12 = nm[5];
              n20 = nm[6]; n21 = nm[7]; n22 = nm[8];
            }
            for (var j = 0; j < cnt; j++) {
              var p = j * itemSize;
              var x = src[p], y = src[p + 1], z = src[p + 2];
              var nx = n00 * x + n01 * y + n02 * z;
              var ny = n10 * x + n11 * y + n12 * z;
              var nz = n20 * x + n21 * y + n22 * z;
              if (!isRigid) {
                var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
                if (len > 0) { nx /= len; ny /= len; nz /= len; }
              }
              var o = (off + j) * itemSize;
              mergedArray[o] = nx; mergedArray[o + 1] = ny; mergedArray[o + 2] = nz;
              for (var w = 3; w < itemSize; w++) mergedArray[o + w] = src[p + w];
            }
          }
        } else if (attr && cnt > 0) {
          mergedArray.set(attr.array.subarray(0, cnt * itemSize), off * itemSize);
        }
        off += cnt;
      }

      var AttrCtor = attr0.constructor;
      var newAttr = new AttrCtor(mergedArray, itemSize);
      if ('normalized' in attr0) newAttr.normalized = attr0.normalized;
      merged.setAttribute(name, newAttr);
    }

    // 索引处理：三角形有 index，线段无
    if (first.index) {
      var totalIdx = 0;
      for (var k = 0; k < items.length; k++) {
        var gi = items[k].srcGeom;
        totalIdx += gi.index ? gi.index.count : gi.attributes.position.count;
      }
      // 普通 Array 填充，直接交给 setIndex（three.js 按实际最大值自动选 Uint16/Uint32）。
      var mergedIdx = new Array(totalIdx);
      var idxOff = 0, vertOff = 0;
      for (var k = 0; k < items.length; k++) {
        var gi = items[k].srcGeom;
        var cnt = gi.attributes.position.count;
        if (gi.index) {
          var arr = gi.index.array;
          for (var j = 0; j < arr.length; j++) mergedIdx[idxOff + j] = arr[j] + vertOff;
          idxOff += arr.length;
        } else {
          for (var j = 0; j < cnt; j++) mergedIdx[idxOff + j] = vertOff + j;
          idxOff += cnt;
        }
        vertOff += cnt;
      }
      merged.setIndex(mergedIdx);
    }

    merged.computeBoundingSphere();
    merged.computeBoundingBox();
    return merged;
  }

  var weldedCache = new Map();
  // 焊接非 indexed、无 uv 的三角形几何：按量化位置去重顶点 + 累加法线 + 建 index。
  // 6203 个 clg003a 实例共享同一非共享几何（4593 顶点 = 1531 面 × 3），焊接一次
  // →约几百顶点 + index，merge 时每实例只变换几百顶点 + 拷贝 index，顶点量降约 9 倍。
  function weldGeometry(geom) {
    if (!geom || geom.index || (geom.attributes && geom.attributes.uv)) return geom;
    var cached = weldedCache.has(geom.uuid);
    if (cached) return weldedCache.get(geom.uuid) || geom;

    var pos = geom.attributes.position;
    var nrm = geom.attributes.normal;
    if (!pos || !nrm) return geom;
    var count = pos.count;
    var itemSize = pos.itemSize;
    var posArr = pos.array;
    var nrmArr = nrm.array;
    var R = 10000; // 1e-4 精度，比 LDraw 3 位小数更细，避免误并不同顶点

    var map = new Map();
    var newPos = [];
    var newNrm = [];
    var index = new Array(count);
    for (var i = 0; i < count; i++) {
      var p = i * itemSize;
      var x = posArr[p], y = posArr[p + 1], z = posArr[p + 2];
      var key = Math.round(x * R) + ',' + Math.round(y * R) + ',' + Math.round(z * R);
      var slot = map.get(key);
      if (slot !== undefined) {
        newNrm[slot * 3] += nrmArr[p];
        newNrm[slot * 3 + 1] += nrmArr[p + 1];
        newNrm[slot * 3 + 2] += nrmArr[p + 2];
        index[i] = slot;
      } else {
        var idx = newPos.length / 3;
        map.set(key, idx);
        newPos.push(x, y, z);
        newNrm.push(nrmArr[p], nrmArr[p + 1], nrmArr[p + 2]);
        index[i] = idx;
      }
    }
    for (var j = 0; j < newNrm.length; j += 3) {
      var l = Math.sqrt(newNrm[j] * newNrm[j] + newNrm[j + 1] * newNrm[j + 1] + newNrm[j + 2] * newNrm[j + 2]);
      if (l > 0) { newNrm[j] /= l; newNrm[j + 1] /= l; newNrm[j + 2] /= l; }
    }

    // 仅当去重后顶点数 < 原顶点数 60% 时才焊接（扇形/共享顶点几何收益大；
    // 标准砖顶点几乎不重复，焊接反而因 index 拷贝变慢）。
    var uniq = newPos.length / 3;
    if (uniq >= count * 0.6) { weldedCache.set(geom.uuid, null); return geom; }

    var w = new geom.constructor();
    w.setAttribute('position', new pos.constructor(new Float32Array(newPos), itemSize));
    w.setAttribute('normal', new nrm.constructor(new Float32Array(newNrm), itemSize));
    w.setIndex(index); // 普通 Array，three.js 自动包装为 Uint16/Uint32BufferAttribute
    weldedCache.set(geom.uuid, w);
    return w;
  }

  function mergeGroups(group, items) {
    var byKey = new Map();
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!byKey.has(it.key)) byKey.set(it.key, []);
      byKey.get(it.key).push(it);
    }
    byKey.forEach(function (arr) {
      if (arr.length < 2) return;
      var merged = mergeTransformed(arr);
      if (!merged) return;
      var m = new arr[0].sample.constructor(merged, arr[0].mat);
      m.frustumCulled = false;
      if (arr[0].cond) m.isConditionalLine = true;
      group.add(m);
      for (var i = 0; i < arr.length; i++) {
        if (arr[i].sample.parent) arr[i].sample.parent.remove(arr[i].sample);
      }
    });
  }

  // 合并一个 step group 内部的所有 mesh / line
  function optimizeStepGroup(group) {
    var Mat4 = null, invGroup = null;
    var tris = [];  // {srcGeom, rel, key, mat, sample}
    var lines = []; // {srcGeom, rel, key, mat, cond, sample}

    group.traverse(function (obj) {
      if (obj === group || !isDrawable(obj)) return;

      if (!Mat4) {
        Mat4 = obj.matrixWorld.constructor; // THREE.Matrix4
        invGroup = new Mat4().copy(group.matrixWorld).invert();
      }
      // obj 相对 step group 的变换（把中间 group 的变换也折算进来）
      var rel = new Mat4().multiplyMatrices(invGroup, obj.matrixWorld);
      var mat = getMat(obj);

      if (obj.isMesh) {
        var c = (obj.userData && obj.userData.origColor) || (mat && mat.color) || null;
        var trans = !!(mat && (mat.transparent || (mat.opacity !== undefined && mat.opacity < 1)));
        var side = mat ? mat.side : 0;
        tris.push({
          srcGeom: weldGeometry(obj.geometry),
          rel: rel,
          key: colorHex(c) + '|' + (trans ? '1' : '0') + '|' + side,
          mat: mat,
          sample: obj
        });
      } else {
        var e2 = (obj.userData && obj.userData.origEdgeColor) ||
          (mat && (mat.color || (mat.uniforms && mat.uniforms.diffuse && mat.uniforms.diffuse.value))) || null;
        var cond = !!(obj.isConditionalLine || (mat && mat.isLDrawConditionalLineMaterial));
        lines.push({
          srcGeom: obj.geometry,
          rel: rel,
          key: (cond ? 'c' : 'n') + '|' + colorHex(e2),
          mat: mat,
          cond: cond,
          sample: obj
        });
      }
    });

    mergeGroups(group, tris);
    mergeGroups(group, lines);
  }

  function countDrawables(root) {
    var n = 0;
    root.traverse(function (o) { if (isDrawable(o)) n++; });
    return n;
  }

  // Fe = wrapper（Fe.children[0] = T = LDRLoader 根，T.children = 各 step group）
  window.__jimuOptimize = function (Fe) {
    try {
      var tEntry = (typeof performance !== 'undefined') ? performance.now() : 0;
      var T = Fe && Fe.children && Fe.children[0];
      if (!T || !T.children || !T.children.length) return;
      var before = countDrawables(Fe);
      for (var i = 0; i < T.children.length; i++) {
        var g = T.children[i];
        if (g && g.traverse) optimizeStepGroup(g);
      }
      var after = countDrawables(Fe);
      var tExit = (typeof performance !== 'undefined') ? performance.now() : 0;
      try { console.log('[jimu-optimize] drawables ' + before + ' -> ' + after + ' | entry=' + Math.round(tEntry) + 'ms merge=' + Math.round(tExit - tEntry) + 'ms'); } catch (e) {}
    } catch (e) {
      try { console.warn('[jimu-optimize] failed:', e); } catch (e2) {}
    }
  };
})();
