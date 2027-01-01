import * as fs from 'fs';
import * as path from 'path';
import { StatusHandler } from '../src/status';
import { LOG_MAJOR, Logger, TIME_END, TIME_START } from '../src/util/log_util';
import { AppPaths, PathUtil } from '../src/util/path_util';
import { WorkerClient } from '../src/worker_client';
import { AssignParams, ExportParams, ImportParams, VoxeliseParams } from '../src/worker_types';

export type THeadlessConfig = {
    import: ImportParams.Input,
    voxelise: VoxeliseParams.Input,
    assign: AssignParams.Input,
    export: ExportParams.Input,
    debug: {
        showLogs: boolean,
        showWarnings: boolean,
        showTimings: boolean,
    }
}

export async function runHeadless(headlessConfig: THeadlessConfig) {
    if (headlessConfig.debug.showLogs) {
        Logger.Get.enableLOGMAJOR();
    }
    if (headlessConfig.debug.showWarnings) {
        Logger.Get.enableLOGWARN();
    }
    if (headlessConfig.debug.showTimings) {
        Logger.Get.enableLOGTIME();
    }

    const worker = WorkerClient.Get;
    {
        TIME_START('[TIMER] Importer');
        LOG_MAJOR('\nImporting...');
        // [2026-10-31] mmd-to-mcbuild 修复：import/voxelise/assign/export 均为 async，
        // 原版未 await 导致后续阶段在导入完成前执行（_loadedMesh 为 undefined）。
        await worker.import(headlessConfig.import);
        StatusHandler.Get.dump().clear();
        TIME_END('[TIMER] Importer');
    }
    {
        TIME_START('[TIMER] Voxeliser');
        LOG_MAJOR('\nVoxelising...');
        await worker.voxelise(headlessConfig.voxelise);
        StatusHandler.Get.dump().clear();
        TIME_END('[TIMER] Voxeliser');
    }
    // [2027-01-01] mmd-to-mcbuild 可编辑映射表：记下方块用量统计，导出后写成「方块映射报告」
    let blockUsage: Array<{ name: string, count: number, colour: { r: number, g: number, b: number, a: number } }> = [];
    {
        TIME_START('[TIMER] Assigner');
        LOG_MAJOR('\nAssigning...');
        await worker.assign(headlessConfig.assign);
        blockUsage = worker.getBlockUsage();
        StatusHandler.Get.dump().clear();
        TIME_END('[TIMER] Assigner');
    }
    {
        TIME_START('[TIMER] Exporter');
        LOG_MAJOR('\nExporting...');

        /**
         * The OBJExporter is unique in that it uses the actual render buffer used by WebGL
         * to create its data, in headless mode this render buffer is not created so we must
         * generate it manually
         */
        {
            let result;
            do {
                result = worker.renderChunkedVoxelMesh({
                    enableAmbientOcclusion: headlessConfig.voxelise.enableAmbientOcclusion,
                    desiredHeight: headlessConfig.voxelise.size,
                });
            } while (result.moreVoxelsToBuffer);
        }

        /**
         * [M3] mmd-to-mcbuild：支持多格式导出，环境变量 OTS_FORMATS 逗号分隔
         * （如 "litematic,schem"），默认 litematic。同一 BlockMesh 导出多种格式。
         */
        const formats = (process.env.OTS_FORMATS || 'litematic')
            .split(',').map((f) => f.trim()).filter(Boolean);
        const parsedImport = path.parse(headlessConfig.import.file.name);
        const outputDir = PathUtil.join(AppPaths.Get.base, 'exports');
        fs.mkdirSync(outputDir, { recursive: true });

        /**
         * [2026-12-12] 同名产物不再覆盖：目标已存在则依次尝试 _2 / _3 … 后缀。
         * 起因：输出目录固定、文件名由模型名决定，重跑同一模型（换帧/换颜色/做回归）
         * 会静默覆盖上一次的成果，且不可逆。用户选定「仅冲突时加序号」方案。
         */
        const uniquePath = (fileName: string, extension: string) => {
            let candidate = PathUtil.join(outputDir, fileName + extension);
            let i = 2;
            while (fs.existsSync(candidate)) {
                candidate = PathUtil.join(outputDir, `${fileName}_${i}${extension}`);
                i += 1;
            }
            return candidate;
        };

        for (const format of formats) {
            // [2026-12-12] 每种格式独立兜底：schem 的方块数据长度是 32 位整数，
            // 体积超限时注定写不出来，不应该拖垮整个转换（litematic 是好的）。
            try {
                const exportResult = await worker.export({ exporter: format } as typeof headlessConfig.export);
                StatusHandler.Get.dump().clear();
                const files = exportResult.files;
                if (files.type === 'single') {
                    // extension 自带前导点（如 '.litematic'）
                    const outPath = uniquePath(parsedImport.name, files.extension);
                    fs.writeFileSync(outPath, files.content);
                    LOG_MAJOR(`Written: ${outPath}`);
                } else {
                    for (const region of files.regions) {
                        const outPath = uniquePath(`${parsedImport.name}_${region.name}`, files.extension);
                        fs.writeFileSync(outPath, region.content);
                        LOG_MAJOR(`Written: ${outPath}`);
                    }
                }
            } catch (error: any) {
                LOG_MAJOR(`[跳过] ${format} 格式导出失败：${error?.message ?? error}`);
                LOG_MAJOR(`[跳过] 其余格式不受影响；如需该格式请降低目标高度`);
            }
        }

        /**
         * [2027-01-01] mmd-to-mcbuild 可编辑映射表：「颜色 → 方块」映射报告。
         * 列出本次实际用到的每个方块的源色均值、数量、占比，供用户决定去 exports\方块映射表.txt 删哪些方块。
         * 只读产品，不回读；每次转换单独一份（uniquePath 自动避让重名）。
         */
        try {
            const totalBlocks = blockUsage.reduce((sum, item) => sum + item.count, 0) || 1;
            const hexOf = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
            const lines: string[] = [];
            lines.push('【方块映射报告】' + parsedImport.name);
            lines.push('生成时间：' + new Date().toLocaleString());
            lines.push('目标高度：' + headlessConfig.voxelise.size + ' 格　｜　导出格式：' + formats.join('、'));
            lines.push('可用方块：' + headlessConfig.assign.blockPalette.length + ' 个　｜　总方块数：' + totalBlocks + '　｜　用到的方块：' + blockUsage.length + ' 种');
            lines.push('');
            lines.push('说明：左边是体素原始颜色的平均值，右边是最终选中的方块。');
            lines.push('想换掉某个方块：打开 exports\\方块映射表.txt，把那一行删掉（或在行首加 #），重新转换即可。');
            lines.push('只留几种想要的方块 = 把其余行全删掉，软件就只在这几种里挑最接近的。');
            lines.push('');
            lines.push('颜色均值   方块                                  数量        占比');
            lines.push('--------   -----------------------------------   ---------   ------');
            for (const item of blockUsage) {
                const c = item.colour;
                const hex = '#' + hexOf(c.r) + hexOf(c.g) + hexOf(c.b);
                const pct = (item.count / totalBlocks * 100).toFixed(2) + '%';
                lines.push(hex + '   ' + item.name.padEnd(35, ' ') + '   ' + String(item.count).padStart(9, ' ') + '   ' + pct.padStart(7, ' '));
            }
            const reportPath = uniquePath(parsedImport.name + '_方块映射报告', '.txt');
            fs.writeFileSync(reportPath, '\ufeff' + lines.join('\r\n') + '\r\n', 'utf8');
            LOG_MAJOR(`Written: ${reportPath}`);
        } catch (error: any) {
            LOG_MAJOR(`[映射报告] 写出失败：${error?.message ?? error}`);
        }
        TIME_END('[TIMER] Exporter');
    }
}
