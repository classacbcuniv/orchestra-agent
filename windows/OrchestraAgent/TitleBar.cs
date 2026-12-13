using System.Drawing.Drawing2D;
using System.Drawing.Text;

namespace OrchestraAgent;

/// <summary>
/// 직접 그리는 제목 표시줄. Windows 가 그리던 띠(아이콘·제목·최소화/최대화/닫기)를 없애고 그 자리에 놓는다.
/// 앱 화면과 같은 바탕색을 써서 한 화면처럼 이어진다. 단추가 아닌 곳은 "비어 있다"고 답해(HTTRANSPARENT)
/// 창이 직접 받게 하므로, 끌어서 옮기기·두 번 눌러 최대화·오른쪽 눌러 창 메뉴·화면 가장자리에 붙이기는 Windows 가 그대로 해 준다.
/// </summary>
internal sealed class TitleBar : Control
{
    public const int LogicalHeight = 40;
    private const int LogicalButtonWidth = 46;
    private const int LogicalResizeBand = 6;   // 위쪽 가장자리: 여기서는 창 크기를 바꾼다
    private const int WM_NCHITTEST = 0x0084;
    private const int HTTRANSPARENT = -1;

    public enum Part { None, Minimize, Maximize, Close }

    /// <summary>한 벌의 색. 앱 화면(app.css)의 변수 값과 같다.</summary>
    public readonly record struct Palette(Color Back, Color Ink, Color Sub, Color Muted, Color Hover, Color Pressed)
    {
        public static readonly Palette Light = new(Color.FromArgb(0xF5, 0xF6, 0xF8), Color.FromArgb(0x0E, 0x1A, 0x2B), Color.FromArgb(0x5B, 0x66, 0x76), Color.FromArgb(0x8A, 0x93, 0xA1), Color.FromArgb(0xE3, 0xE6, 0xEB), Color.FromArgb(0xD6, 0xDA, 0xE1));
        public static readonly Palette Dark = new(Color.FromArgb(0x0E, 0x11, 0x16), Color.FromArgb(0xE7, 0xEB, 0xF1), Color.FromArgb(0xA4, 0xAE, 0xBC), Color.FromArgb(0x6E, 0x78, 0x88), Color.FromArgb(0x22, 0x28, 0x32), Color.FromArgb(0x2A, 0x31, 0x3C));
    }
    /// <summary>
    /// 기획 탭의 바탕. 화면(app.css 의 --plan-g0 · g1 · g2)이 기획 단추에서 퍼지는 방사형 그라데이션이라, 제목 표시줄도 같은 중심에서 이어 그려야 경계가 보이지 않는다.
    /// Center 는 이 표시줄 기준 자리(장치 픽셀), Scale 은 화면의 CSS 픽셀 하나가 장치 픽셀 몇 개인지.
    /// </summary>
    public readonly record struct Ground(Color Near, Color Mid, Color Far, PointF Center, float Scale)
    {
        public static Ground Plan(bool dark, PointF center, float scale) => dark
            ? new(Color.FromArgb(0x2B, 0x1B, 0x11), Color.FromArgb(0x1C, 0x15, 0x11), Color.FromArgb(0x12, 0x11, 0x0F), center, scale)
            : new(Color.FromArgb(0xFC, 0xE0, 0xCC), Color.FromArgb(0xFD, 0xEB, 0xDE), Color.FromArgb(0xFE, 0xF2, 0xEA), center, scale);
    }
    private static readonly Color CloseHover = Color.FromArgb(0xC4, 0x2B, 0x1C);
    private static readonly Color ClosePressed = Color.FromArgb(0xA3, 0x23, 0x17);

    private bool dark;
    private bool active = true;
    private Part hover = Part.None;
    private Part down = Part.None;
    // 탭을 바꿀 때: 화면과 같이, 누른 탭 자리에서 새 바탕이 원으로 퍼진다
    private const int SpreadMs = 500;
    private Ground? ground;
    private Ground? under;
    private PointF spreadAt;
    private float spreadMax;
    private float spreadRadius = -1;
    private readonly System.Diagnostics.Stopwatch spreadClock = new();
    private readonly System.Windows.Forms.Timer spreadTimer = new() { Interval = 15 };

    public TitleBar()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        SetStyle(ControlStyles.Selectable, false);
        Dock = DockStyle.Top;
        TabStop = false;
        Height = LogicalHeight;
        AccessibleName = "제목 표시줄";
        spreadTimer.Tick += (_, _) => StepSpread();
    }

    [System.ComponentModel.DesignerSerializationVisibility(System.ComponentModel.DesignerSerializationVisibility.Hidden)]
    public Icon? AppIcon { get; set; }
    [System.ComponentModel.DesignerSerializationVisibility(System.ComponentModel.DesignerSerializationVisibility.Hidden)]
    public string Title { get; set; } = "";

    public void SetTheme(bool isDark) { if (dark == isDark) return; dark = isDark; Invalidate(); }
    /// <summary>바탕을 바꾼다(null 이면 평소의 단색). spread 를 주면 그 자리에서 그 반지름까지 원으로 퍼지며 바뀐다.</summary>
    public void SetGround(Ground? next, (PointF At, float Radius)? spread = null)
    {
        if (Nullable.Equals(ground, next)) return;
        var before = ground;
        ground = next;
        spreadTimer.Stop();
        spreadRadius = -1;
        if (spread is { Radius: > 0 } go && IsHandleCreated)
        {
            under = before; spreadAt = go.At; spreadMax = go.Radius; spreadRadius = 0;
            spreadClock.Restart();
            spreadTimer.Start();
        }
        Invalidate();
    }
    private void StepSpread()
    {
        var t = spreadClock.ElapsedMilliseconds / (double)SpreadMs;
        if (t >= 1) { spreadTimer.Stop(); spreadRadius = -1; under = null; }
        else spreadRadius = (float)(Ease(t) * spreadMax);
        Invalidate();
    }
    /// <summary>화면의 cubic-bezier(.4, 0, .2, 1) 과 같은 빠르기 곡선.</summary>
    internal static double Ease(double t)
    {
        const double x1 = .4, y1 = 0, x2 = .2, y2 = 1;
        static double At(double s, double a, double b) => 3 * (1 - s) * (1 - s) * s * a + 3 * (1 - s) * s * s * b + s * s * s;
        double lo = 0, hi = 1;
        for (var i = 0; i < 24; i++) { var mid = (lo + hi) / 2; if (At(mid, x1, x2) < t) lo = mid; else hi = mid; }
        return At((lo + hi) / 2, y1, y2);
    }
    protected override void Dispose(bool disposing) { if (disposing) spreadTimer.Dispose(); base.Dispose(disposing); }
    public void SetActive(bool isActive) { if (active == isActive) return; active = isActive; Invalidate(); }

    private int Scale(int logical) => Math.Max(1, (int)Math.Round(logical * DeviceDpi / 96.0));
    private bool Maximized => FindForm()?.WindowState == FormWindowState.Maximized;

    /// <summary>창 크기에 맞춰 높이를 다시 잡는다(모니터 배율이 바뀌었을 때).</summary>
    public void FitHeight() { var h = Scale(LogicalHeight); if (Height != h) Height = h; }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); FitHeight(); }
    protected override void OnDpiChangedAfterParent(EventArgs e) { base.OnDpiChangedAfterParent(e); FitHeight(); Invalidate(); }

    private static Rectangle ButtonRect(Part part, Size size, int buttonWidth) => part switch
    {
        Part.Close => new Rectangle(size.Width - buttonWidth, 0, buttonWidth, size.Height),
        Part.Maximize => new Rectangle(size.Width - buttonWidth * 2, 0, buttonWidth, size.Height),
        Part.Minimize => new Rectangle(size.Width - buttonWidth * 3, 0, buttonWidth, size.Height),
        _ => Rectangle.Empty,
    };

    /// <summary>이 점에 있는 단추. 단추가 없는 곳(끌 수 있는 곳)이면 None.</summary>
    public Part PartAt(Point point)
    {
        if (point.Y < 0 || point.Y >= Height) return Part.None;
        foreach (var part in new[] { Part.Close, Part.Maximize, Part.Minimize })
            if (ButtonRect(part, ClientSize, Scale(LogicalButtonWidth)).Contains(point)) return part;
        return Part.None;
    }

    /// <summary>단추의 가운데 점(시험에서 눌러 볼 자리).</summary>
    public Point CenterOf(Part part) { var r = ButtonRect(part, ClientSize, Scale(LogicalButtonWidth)); return new Point(r.Left + r.Width / 2, r.Top + r.Height / 2); }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCHITTEST)
        {
            var screen = new Point(unchecked((short)(long)m.LParam), unchecked((short)((long)m.LParam >> 16)));
            var point = PointToClient(screen);
            // 단추가 아닌 곳과, 창 맨 위 가장자리(크기 조절 자리)는 창이 직접 받게 한다
            if (PartAt(point) == Part.None || (!Maximized && point.Y < Scale(LogicalResizeBand))) { m.Result = HTTRANSPARENT; return; }
        }
        base.WndProc(ref m);
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        var now = PartAt(e.Location);
        if (now != hover) { hover = now; Invalidate(); }
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        if (hover != Part.None || down != Part.None) { hover = Part.None; if (!Capture) down = Part.None; Invalidate(); }
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button != MouseButtons.Left) return;
        down = PartAt(e.Location);
        Invalidate();
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        var pressed = down;
        down = Part.None;
        Invalidate();
        if (e.Button == MouseButtons.Left && pressed != Part.None && pressed == PartAt(e.Location)) Run(pressed);
    }

    /// <summary>단추가 하는 일. 닫기는 창의 닫기 확인(진행 중인 작업 묻기)을 그대로 거친다.</summary>
    public void Run(Part part)
    {
        var form = FindForm();
        if (form is null) return;
        switch (part)
        {
            case Part.Minimize: form.WindowState = FormWindowState.Minimized; break;
            case Part.Maximize: form.WindowState = form.WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; break;
            case Part.Close: form.Close(); break;
        }
        hover = Part.None;
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e) =>
        Render(e.Graphics, ClientSize, DeviceDpi, dark ? Palette.Dark : Palette.Light, active, Maximized, hover, down, AppIcon, Title, ground, under, spreadAt, spreadRadius);

    /// <summary>제목 표시줄 한 줄을 그린다. 화면과 미리 보기(--titlebar-preview)가 같은 코드를 쓴다.</summary>
    public static void Render(Graphics g, Size size, int dpi, Palette colors, bool active, bool maximized, Part hover, Part down, Icon? icon, string title,
        Ground? ground = null, Ground? under = null, PointF spreadAt = default, float spreadRadius = -1)
    {
        int S(double logical) => Math.Max(1, (int)Math.Round(logical * dpi / 96.0));
        // 바탕. 퍼지는 중이면 예전 바탕 위에, 원 안쪽만 새 바탕으로 덮는다
        PaintGround(g, size, colors, spreadRadius >= 0 ? under : ground);
        if (spreadRadius > 0)
        {
            using var circle = new GraphicsPath();
            circle.AddEllipse(spreadAt.X - spreadRadius, spreadAt.Y - spreadRadius, spreadRadius * 2, spreadRadius * 2);
            var saved = g.Save();
            g.SetClip(circle, CombineMode.Intersect);
            PaintGround(g, size, colors, ground);
            g.Restore(saved);
        }

        // 왼쪽: 아이콘과 이름
        var x = S(16);
        if (icon is not null)
        {
            var side = S(16);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            using var sized = new Icon(icon, new Size(side, side));
            g.DrawIcon(sized, new Rectangle(x, (size.Height - side) / 2, side, side));
            x += side + S(10);
        }
        if (title.Length > 0)
        {
            // 앱 화면의 글꼴(타자기 모양)과 어울리게 Courier New 를 쓴다. 색 번짐이 없게 회색조로 다듬는다.
            using var font = new Font("Courier New", 13f * dpi / 96f, FontStyle.Bold, GraphicsUnit.Pixel);
            using var brush = new SolidBrush(active ? colors.Sub : colors.Muted);
            using var format = new StringFormat(StringFormatFlags.NoWrap) { LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter };
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            var room = new RectangleF(x, S(1), Math.Max(0, size.Width - x - S(LogicalButtonWidth) * 3 - S(8)), size.Height);
            g.DrawString(title, font, brush, room, format);
        }

        // 오른쪽: 최소화 · 최대화(되돌리기) · 닫기
        var width = S(LogicalButtonWidth);
        foreach (var part in new[] { Part.Minimize, Part.Maximize, Part.Close })
        {
            var rect = ButtonRect(part, size, width);
            var isDown = down == part && hover == part;
            var isHover = hover == part && down is Part.None;
            var glyph = active ? colors.Ink : colors.Muted;
            if (isDown || isHover)
            {
                // 주황 바탕 위에서는 회색 칸 대신 글자색을 옅게 덮는다
                var fill = part == Part.Close ? (isDown ? ClosePressed : CloseHover) : ground is null ? (isDown ? colors.Pressed : colors.Hover) : Color.FromArgb(isDown ? 44 : 24, colors.Ink);
                using var brush = new SolidBrush(fill);
                g.FillRectangle(brush, rect);
                glyph = part == Part.Close ? Color.White : colors.Ink;
            }
            DrawGlyph(g, part, rect, S(10), Math.Max(1f, dpi / 96f), glyph, maximized);
        }
    }

    private static void PaintGround(Graphics g, Size size, Palette colors, Ground? ground)
    {
        if (ground is not Ground at) { using var back = new SolidBrush(colors.Back); g.FillRectangle(back, 0, 0, size.Width, size.Height); return; }
        using (var far = new SolidBrush(at.Far)) g.FillRectangle(far, 0, 0, size.Width, size.Height);
        const float near = 420f, edge = 1500f; // app.css 의 그라데이션 자리(CSS 픽셀)
        var r = edge * Math.Max(0.1f, at.Scale);
        using var path = new GraphicsPath();
        path.AddEllipse(at.Center.X - r, at.Center.Y - r, r * 2, r * 2);
        using var brush = new PathGradientBrush(path) { CenterPoint = at.Center, InterpolationColors = new ColorBlend { Colors = new[] { at.Far, at.Mid, at.Near }, Positions = new[] { 0f, 1f - near / edge, 1f } } };
        g.FillRectangle(brush, 0, 0, size.Width, size.Height);
    }

    private static void DrawGlyph(Graphics g, Part part, Rectangle rect, int side, float stroke, Color color, bool maximized)
    {
        var left = rect.Left + (rect.Width - side) / 2;
        var top = rect.Top + (rect.Height - side) / 2;
        using var pen = new Pen(color, stroke);
        var before = g.SmoothingMode;
        g.SmoothingMode = SmoothingMode.None;
        switch (part)
        {
            case Part.Minimize:
                g.DrawLine(pen, left, top + side / 2, left + side, top + side / 2);
                break;
            case Part.Maximize when !maximized:
                g.DrawRectangle(pen, left, top, side, side);
                break;
            case Part.Maximize:
            {
                var gap = Math.Max(2, side / 4);
                g.DrawRectangle(pen, left, top + gap, side - gap, side - gap);            // 앞 창
                g.DrawLines(pen, new[] { new Point(left + gap, top + gap), new Point(left + gap, top), new Point(left + side, top), new Point(left + side, top + side - gap), new Point(left + side - gap, top + side - gap) }); // 뒤 창
                break;
            }
            case Part.Close:
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.DrawLine(pen, left, top, left + side, top + side);
                g.DrawLine(pen, left + side, top, left, top + side);
                break;
        }
        g.SmoothingMode = before;
    }
}
