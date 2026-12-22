"""生成一份模拟知网版式的中文测试 PDF（4 页：单栏首页、正文页、双栏页、纯图像页）。"""
import sys
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from PIL import Image, ImageDraw, ImageFont

pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
F = 'STSong-Light'
W, H = A4
L, R = 72, W - 72

BODY = ('冷战结束以来，中等强国在大国竞争中的战略选择呈现出明显的分化。有的国家选择追随，有的国家选择制衡，'
        '更多的国家则在两者之间采取对冲战略。既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量'
        '如何经由具体的传导机制塑造国家的战略选择。本文认为，决策者对结构压力的认知框架决定了威胁评估的方向，'
        '而国内动员能力则决定了战略调整的幅度，这一因果链条的闭合依赖于两者的互动。')


def wrap(text, size, width):
    per = int(width // size)
    return [text[i:i + per] for i in range(0, len(text), per)]


def header(c, n):
    c.setFont(F, 9)
    c.drawString(L, H - 40, '世界经济与政治 2024 年第 5 期')
    c.drawRightString(R, H - 40, f'·{n}·')
    # 知网水印行
    c.setFont('Helvetica', 6)
    c.drawString(L, 20, '(C)1994-2024 China Academic Journal Electronic Publishing House. All rights reserved. http://www.cnki.net')
    # 斜向水印
    c.saveState()
    c.setFont('Helvetica', 30)
    c.setFillGray(0.92)
    c.translate(W / 2, H / 2)
    c.rotate(45)
    c.drawCentredString(0, 0, 'www.cnki.net')
    c.restoreState()


def para(c, y, text, size=10.5, indent=True, x0=L, x1=R, lead=1.75):
    lines = wrap(('\u3000\u3000' if indent else '') + text, size, x1 - x0)
    c.setFont(F, size)
    for ln in lines:
        c.drawString(x0, y, ln)
        y -= size * lead
    return y


def footnotes(c, notes, y=150):
    c.line(L, y + 14, L + 120, y + 14)
    for n in notes:
        y = para(c, y, n, size=8, indent=False, lead=1.5) - 2


def main(out):
    c = canvas.Canvas(out, pagesize=A4)
    # 第 1 页
    header(c, 45)
    c.setFont(F, 18)
    c.drawCentredString(W / 2, H - 100, '结构压力、认知框架与战略选择')
    c.setFont(F, 13)
    c.drawCentredString(W / 2, H - 125, '——以冷战后中等强国的对冲行为为例')
    c.setFont(F, 12)
    c.drawCentredString(W / 2, H - 155, '张三  李四')
    y = para(c, H - 190, '【内容提要】' + BODY[:150], size=9, indent=False)
    y = para(c, y - 4, '【关键词】新古典现实主义；对冲；战略选择；认知框架', size=9, indent=False)
    y = para(c, y - 2, '【作者简介】张三，北京大学国际关系学院副教授；李四，北京大学国际关系学院博士研究生。', size=9, indent=False)
    y = para(c, y - 2, '【中图分类号】D81  【文献标识码】A  DOI：10.19422/j.cnki.wep.2024.05.003', size=9, indent=False)
    c.setFont(F, 12)
    c.drawString(L, y - 14, '一、问题的提出')
    y = para(c, y - 40, BODY)
    y = para(c, y, BODY[40:] + '①')
    footnotes(c, ['① 本文系国家社会科学基金一般项目“中等强国对冲战略研究”（批准号：23BGJ001）的阶段性成果。'])
    c.showPage()
    # 第 2 页
    header(c, 46)
    c.setFont(F, 12)
    c.drawString(L, H - 80, '二、既有研究及其不足')
    y = para(c, H - 110, BODY + '②')
    y = para(c, y, '结构现实主义强调体系压力的决定性作用，' + BODY[60:])
    y = para(c, y, '新古典现实主义则将国内变量引入分析框架。③' + BODY[:90])
    footnotes(c, ['② 参见肯尼思·华尔兹：《国际政治理论》，信强译，上海人民出版社 2003 年版，第 102 页。',
                  '③ Gideon Rose, "Neoclassical Realism and Theories of Foreign Policy," World Politics, Vol. 51, No. 1, 1998, pp. 144-172.'])
    c.showPage()
    # 第 3 页：双栏（右栏底部带小字号页下注，模拟《当代世界》等双栏期刊）
    header(c, 47)
    mid = W / 2
    yl = para(c, H - 90, '三、理论框架 ' + BODY + BODY, x0=L, x1=mid - 12)
    yr = para(c, H - 90, '四、案例检验 ' + BODY[30:] + '①', x0=mid + 12, x1=R)
    c.line(mid + 12, 134, mid + 100, 134)
    para(c, 120, '① 双栏页右栏底部注释：参见某国国家安全战略报告，2025 年第 12 页。', size=8, indent=False, x0=mid + 12, x1=R, lead=1.5)
    c.showPage()
    # 第 4 页：纯图像（模拟扫描页）
    img = Image.new('L', (1240, 1754), 255)
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc', 30)
    small = ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc', 22)
    d.text((1060, 60), '·48·', font=small, fill=0)
    d.text((120, 160), '五、结论', font=font, fill=0)
    yy = 240
    for ln in wrap(BODY, 30, 1000):
        d.text((120, yy), ln, font=font, fill=0)
        yy += 56
    img.save('/tmp/scan.png')
    c.drawImage('/tmp/scan.png', 0, 0, W, H)
    c.showPage()
    c.save()


if __name__ == '__main__':
    main(sys.argv[1])
