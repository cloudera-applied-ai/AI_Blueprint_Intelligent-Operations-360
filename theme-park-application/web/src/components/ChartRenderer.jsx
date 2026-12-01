import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, LineChart, Line, Legend } from 'recharts'
import { chart, CHART_COLORS } from './park360/ui'

// Dark recharts styling and palette are shared from park360/ui (see web/CLAUDE.md).
const CHART_PALETTE = CHART_COLORS
const CHART_GRID = chart.grid
const CHART_AXIS = chart.axis
const { cursor: _cursor, ...CHART_TOOLTIP } = chart.tooltip
const BAR_CURSOR = { fill: _cursor.fill }
const LINE_CURSOR = { stroke: _cursor.stroke }
const LEGEND = chart.legend
// LLM configs often carry Chart.js light-theme colours; only keep explicit ones
// that are a single string, and fall back to the palette by series index.
const seriesColor = (c, i) => (typeof c === 'string' && c ? c : CHART_PALETTE[i % CHART_PALETTE.length])

/**
 * Renders Chart.js-style configs with Recharts.
 *
 * `content` is LLM output: prose with fenced ```json chart configs, rendered in
 * order. `chart` is a single already-parsed config, for callers that extract
 * charts themselves.
 */
export default function ChartRenderer({ content = '', chart = null }) {
  const detectAllChartData = (text) => {
    try {
      let textParts = []
      let lastIndex = 0
      
      const codeBlockRegex = /```(?:json|javascript)?\s*(\{[\s\S]*?\})\s*```/g
      let match
      
      
      while ((match = codeBlockRegex.exec(text)) !== null) {
        
        if (match.index > lastIndex) {
          const textBefore = text.substring(lastIndex, match.index).trim()
          if (textBefore) {
            textParts.push({ type: 'text', content: textBefore })
          }
        }
        
        try {
          const parsed = JSON.parse(match[1])
          
          const isValidChart = (
            parsed.type && parsed.data && 
            (
              (parsed.data.labels && parsed.data.datasets) ||
              (parsed.type === 'pie' && Array.isArray(parsed.data)) ||
              (parsed.data.categories && parsed.data.series) ||
              (Array.isArray(parsed.data) && parsed.data.length > 0)
            )
          )
          
          if (isValidChart) {
            textParts.push({ type: 'chart', content: parsed })
          } else {
            textParts.push({ type: 'text', content: match[0] })
          }
        } catch {
          textParts.push({ type: 'text', content: match[0] })
        }
        
        lastIndex = codeBlockRegex.lastIndex
      }
      
      
      if (lastIndex < text.length) {
        const textAfter = text.substring(lastIndex).trim()
        if (textAfter) {
          textParts.push({ type: 'text', content: textAfter })
        }
      }
      
      if (textParts.length === 0) {
        const inlineJsonRegex = /(\{[^}]*"type"[^}]*"data"[^}]*\})/g
        let inlineMatch
        lastIndex = 0
        
        while ((inlineMatch = inlineJsonRegex.exec(text)) !== null) {
          if (inlineMatch.index > lastIndex) {
            const textBefore = text.substring(lastIndex, inlineMatch.index).trim()
            if (textBefore) {
              textParts.push({ type: 'text', content: textBefore })
            }
          }
          
          try {
            const parsed = JSON.parse(inlineMatch[1])
            if (parsed.type && parsed.data && parsed.data.labels && parsed.data.datasets) {
              textParts.push({ type: 'chart', content: parsed })
            } else {
              textParts.push({ type: 'text', content: inlineMatch[0] })
            }
          } catch {
            textParts.push({ type: 'text', content: inlineMatch[0] })
          }
          
          lastIndex = inlineJsonRegex.lastIndex
        }
        
        if (textParts.length === 0) {
          return [{ type: 'text', content: text }]
        }
        
        if (lastIndex < text.length) {
          const textAfter = text.substring(lastIndex).trim()
          if (textAfter) {
            textParts.push({ type: 'text', content: textAfter })
          }
        }
      }
      
      return textParts
    } catch {
      return [{ type: 'text', content: text }]
    }
  }

  const convertToRechartsData = (chartData) => {
    if (!chartData || !chartData.data) return null

    const { type, title, data, options } = chartData
    
    let labels, datasets
    
    if (data.labels && data.datasets) {
      labels = data.labels
      datasets = data.datasets
    } else if (Array.isArray(data)) {
      labels = data.map((item, index) => item.name || item.label || `Item ${index + 1}`)
      datasets = [{ data: data.map(item => item.value || item.y || item), label: 'Data' }]
    } else if (data.categories && data.series) {
      labels = data.categories
      datasets = data.series
    } else {
      return null
    }

    if (type === 'bar') {
      
      if (datasets.length === labels.length && datasets.every(d => d.data.length === 1)) {
        const rechartsData = labels.map((label, index) => ({
          name: label,
          value: datasets[index]?.data[0] || 0,
          fill: CHART_PALETTE[0]
        }))
        
        return {
          type: 'bar',
          title,
          data: rechartsData,
          datasets,
          options,
          singleSeries: true // Flag to indicate single series data
        }
      } else {
        const rechartsData = labels.map((label, index) => {
          const dataPoint = { name: label }
          datasets.forEach((dataset, datasetIndex) => {
            dataPoint[dataset.label || `Dataset ${datasetIndex}`] = dataset.data[index] || 0
          })
          return dataPoint
        })

        return {
          type: 'bar',
          title,
          data: rechartsData,
          datasets,
          options,
          singleSeries: false
        }
      }
    }

    if (type === 'pie') {
      const rechartsData = labels.map((label, index) => ({
        name: label,
        value: datasets[0]?.data[index] || 0,
        color: Array.isArray(datasets[0]?.backgroundColor) ? seriesColor(datasets[0].backgroundColor[index], index) : CHART_PALETTE[index % CHART_PALETTE.length]
      }))

      return {
        type: 'pie',
        title,
        data: rechartsData,
        datasets,
        options
      }
    }

    if (type === 'line') {
      const rechartsData = labels.map((label, index) => {
        const dataPoint = { name: label }
        datasets.forEach((dataset, datasetIndex) => {
          dataPoint[dataset.label || `Dataset ${datasetIndex}`] = dataset.data[index] || 0
        })
        return dataPoint
      })

      return {
        type: 'line',
        title,
        data: rechartsData,
        datasets,
        options
      }
    }

    return null
  }

  const renderChart = (chartConfig) => {
    const { type, title, data, datasets, singleSeries } = chartConfig

    if (type === 'bar') {
      return (
        <div className="w-full">
          {title && <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h3>}
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data}>
                <CartesianGrid {...CHART_GRID} />
                <XAxis dataKey="name" {...CHART_AXIS} angle={-35} textAnchor="end" height={60} interval={0} />
                <YAxis {...CHART_AXIS} width={44} />
                <Tooltip {...CHART_TOOLTIP} cursor={BAR_CURSOR} />
                {!singleSeries && datasets.length > 1 && <Legend {...LEGEND} />}
                {singleSeries ? (
                  <Bar dataKey="value" fill={CHART_PALETTE[0]} radius={[3, 3, 0, 0]} />
                ) : (
                  datasets.map((dataset, index) => (
                    <Bar 
                      key={index}
                      dataKey={dataset.label || `Dataset ${index}`}
                      fill={seriesColor(dataset.backgroundColor, index)}
                      radius={[3, 3, 0, 0]}
                    />
                  ))
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )
    }

    if (type === 'pie') {
      return (
        <div className="w-full">
          {title && <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h3>}
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={data}
                  cx="50%"
                  cy="50%"
                  labelLine={false}
                  label={({ name, percent }) => `${name} ${(percent * 100).toFixed(0)}%`}
                  outerRadius={80}
                  innerRadius={44}
                  stroke="#ffffff"
                  fill={CHART_PALETTE[0]}
                  dataKey="value"
                >
                  {data.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={entry.color || CHART_PALETTE[index % CHART_PALETTE.length]} />
                  ))}
                </Pie>
                <Tooltip {...CHART_TOOLTIP} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>
      )
    }

    if (type === 'line') {
      return (
        <div className="w-full">
          {title && <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h3>}
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={data}>
                <CartesianGrid {...CHART_GRID} />
                {datasets.length > 1 && <Legend {...LEGEND} />}
                <XAxis dataKey="name" {...CHART_AXIS} />
                <YAxis {...CHART_AXIS} width={44} />
                <Tooltip {...CHART_TOOLTIP} cursor={LINE_CURSOR} />
                {datasets.map((dataset, index) => (
                  <Line 
                    key={index}
                    type="monotone"
                    dataKey={dataset.label || `Dataset ${index}`}
                    stroke={seriesColor(dataset.borderColor, index)}
                    strokeWidth={2}
                    dot={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )
    }

    return null
  }

  const contentParts = chart ? [{ type: 'chart', content: chart }] : detectAllChartData(content)
  
  return (
    <div className="space-y-4">
      {contentParts.map((part, index) => {
        if (part.type === 'text') {
          return (
            <p key={index} className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
              {part.content}
            </p>
          )
        } else if (part.type === 'chart') {
          const chartConfig = convertToRechartsData(part.content)
          if (chartConfig) {
            return (
              <div key={index} className="my-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
                {renderChart(chartConfig)}
              </div>
            )
          } else {
            return (
              <p key={index} className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
                {JSON.stringify(part.content, null, 2)}
              </p>
            )
          }
        }
        return null
      })}
    </div>
  )
}